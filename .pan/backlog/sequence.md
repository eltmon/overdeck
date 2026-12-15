# Backlog Sequence

_Last sequenced: 2026-12-15T17:35:10.702298Z · model: claude-opus-5-5 · open: 844_


| rank | issue | size | importance | condition | epic | depends-on | why |
|------|-------|------|------------|-----------|------|------------|-----|
| 1 | PAN-6469 | S | medium | ok |  |  | read_conversation MCP tool rejects the numeric /conv/<id>, and ignores limit without before (1M-char first read). |
| 1 | PAN-6505 | XL | medium | ok | ✓ |  | Epic container for the AI software factory (18 children, order book in drain). PRD not linked yet; held for release checkpoint. |
| 1 | PAN-6599 | S | medium | ok |  |  | Lane launches and trigger deliveries still refuse on CPU pressure; warn instead. Operator approved 2026-12-15. |
| 1 | PAN-6600 | M | medium | ok |  |  | Restore the draggable split in the left column so Conversations can grow and Issues stay reachable. Operator request. |
| 1 | PAN-6606 | M | critical | ok |  |  | Statusline fetches the usage endpoint per render with no lock or backoff, keeping the account 429ed; render from stdin rate_limits. |
| 7 | PAN-5566 | M | high | ok |  |  | UI/help text says Auto blocks destructive calls but the hook approves all; repo .pan.yaml can set bypass mode. |
| 8 | PAN-6131 | M | critical | ok |  |  | Isolated agents cannot git push over SSH (key and agent socket hidden); every SSH-remote project, incl. all MYN repos, cannot deliver. |
| 8 | PAN-6133 | S | critical | needs-refinement |  |  | PAN-6134 (#6191) now sets feature upstreams at creation and before launch; likely fixed. Verify on a sandboxed agent, then close. |
| 9 | PAN-6476 | M | critical | ok |  |  | Hung tmux/ps/inotify leaf reads pin health single-flights; after PAN-6177's 120s fallback ages out, starts get 503. Add leaf timeouts. |
| 9 | PAN-6497 | S | high | ok |  |  | Vitest worker console-RPC teardown error fails PR test shards after all tests pass; third stray source since #3815/#3669. |
| 9 | PAN-6527 | S | critical | ok |  |  | Review request right after a push reads a stale GitHub head; stalled PAN-6512, PAN-6513 and PAN-630 (already-passed, tests-requeued). |
| 9 | PAN-6621 | XS | critical | ok |  |  | Divider height assertion fails main CI by 0.04 px and delayed the release; add clamp-aware tolerance without changing product behavior. |
| 10 | PAN-3522 | S | critical | ok |  |  | Supervisor watchdog restart-churns under CPU storm; recurred 2026-12-05 and delayed post-planning starts by up to 17.5 h. |
| 10 | PAN-5625 | M | critical | ok |  |  | Approved green PR for new standalone project BT-1 sits 'held'; train never batches and per-PR scheduler defers forever. |
| 10 | PAN-5641 | M | critical | ok |  |  | Polyrepo UAT batch promote and train board read one PR from the non-git root, so no MYN batch can land; walk member repos. |
| 10 | PAN-5819 | M | critical | ok |  |  | GitLab blocked review verdict never reaches the work agent when the MR keeps an earlier approval; unapprove or read review_run_records. |
| 10 | PAN-5864 | S | critical | ok |  |  | Stack restore poll restarts stacks for planning panes, fighting idle-stop; ~12 GB of vite held while gates queue on memory. |
| 10 | PAN-5987 | S | critical | ok |  |  | Watchdog follow-ups from PAN-5974 review: exponential restart backoff, grace only after a real successor, count flapping refusals. |
| 10 | PAN-6579 | XS | high | ok |  |  | oauth-service eviction test (51 real file-store writes) times out at 5 s on CI. Covered by PAN-6580; take alone only if 6580 stalls. |
| 11 | PAN-5926 | M | critical | ok |  |  | UAT ready set drops a polyrepo feature whose pushed head is its reviewed head plus bookkeeping commits; it never joins a batch. |
| 11 | PAN-6062 | M | critical | ok |  |  | Undispatched-review recovery silently skips tails left by an interrupted review dispatch, stalling a review ~42 min with no log line. |
| 11 | PAN-6079 | M | critical | ok |  |  | Committed hook bundle goes stale as two green PRs merge, failing every PR lint and stalling merges; build it automatically. |
| 11 | PAN-6127 | S | critical | ok |  |  | Close-out main-verify fallback walks --first-parent, misses green CI behind a merge commit on main, so pan close is refused. |
| 11 | PAN-6338 | S | critical | ok |  |  | Verification-stuck pause counts any 3 red CI runs, so an agent fixing a different failure each run is paused on an approved PR. |
| 11 | PAN-6383 | S | critical | ok |  |  | Single-repo merge door tells the work agent to git rebase and force-push, which the git guard refuses, so non-clean merges stall. |
| 12 | PAN-4733 | M | high | ok |  |  | Follow-up to closed PAN-4732: root-cause the title-bar spec, move 4 browser specs to a gating test-e2e lane, un-quarantine it. |
| 12 | PAN-5967 | M | high | ok |  |  | Out-of-band merges of Linear/GitLab issues are never detected, so MIN issues sit In Review forever with agents still running. |
| 12 | PAN-6341 | S | high | ok |  |  | Add route-guard and hook-bundle rows to pan done contract gates so agents catch them locally, not after a red CI round. |
| 12 | PAN-6344 | M | high | ok |  |  | No-loss matrix scanner skips nested route files; 24 live routes lack a matrix row. Recurse, add rows, widen the route gate row. |
| 13 | PAN-4710 | S | high | ok |  |  | Deferred plan hand-off retries omit the guardrail ack, so they're refused at 'agent count high' and give up silently; needs handoff |
| 13 | PAN-6346 | XS | high | ok |  |  | Skill ends idle loops with phase=idle but the watchdog stands down only on phase=stopping, so it re-sends /pan-flywheel every 20 min. |
| 14 | PAN-4554 | S | high | ok |  |  | pan start --plan auto finalizes planning but never spawns the work agent; re-test now that likely root cause PAN-5526 merged. |
| 14 | PAN-5527 | M | high | needs-refinement |  |  | Overlaps merged PAN-5526 (consent field, unread marker); unique part is resuming a promotion interrupted by a dashboard death. |
| 14 | PAN-5529 | M | high | ok |  |  | Auto-start hand-off still strands: orphaned consent claims, queued container starts lost on restart, read errors read as revoked. |
| 14 | PAN-5983 | M | high | ok |  |  | Auto-start retry after a failed remote start is refused as 'already running' with no agent alive, then abandoned for good. |
| 14 | PAN-5994 | S | high | ok |  |  | Deleted-branch MR lookup can count an older merged MR on the same branch name; require reviewed head as ancestor of merged head. |
| 14 | PAN-6006 | M | high | ok |  |  | Reaper keep rules: see stash merge commits, hash-check edited Overdeck-written files, inspect .devcontainer, find ignored nested clones. |
| 14 | PAN-6135 | M | high | ok |  |  | Retried polyrepo workspace creation skips root .gitignore/dev; planning then leaves an empty root git repo that blocks start and pan done. |
| 15 | PAN-4547 | M | high | ok |  |  | Restore automatic close-out for verifying-on-main issues whose DoD fully passes; close_out.auto inert since PAN-3917 |
| 15 | PAN-5791 | M | high | ok |  |  | GitHub twin of PAN-5789: auto-merge scheduler and 7 other PR listings run gh at the polyrepo wrapper root; botland never schedules. |
| 15 | PAN-5794 | XS | high | ok |  |  | CodeRabbit Major on merged PR #5793: approval refresher still cannot refresh polyrepo member PRs, the gap PAN-5789 meant to close. |
| 15 | PAN-5824 | L | high | ok |  |  | GitLab free-plan 100/min limit exhausted by MR polling; merge door fails on HTTP 429. Measure, share cache, back off on Retry-After. |
| 15 | PAN-5863 | S | high | ok |  |  | pan close refuses a merged polyrepo issue with no primary-repo MR; use the member-repo forge-merge evidence it already has. |
| 15 | PAN-5868 | S | high | ok |  |  | Follow-up PRs on a branch other than feature/<issue> still cannot be reviewed after #5861; make the convention explicit. |
| 15 | PAN-5915 | S | high | ok |  |  | Merge queue CI wait ends early on one failed forge read and drops the entry; treat read errors as still waiting. |
| 15 | PAN-5916 | S | high | ok |  |  | waitingQueues is a Set, so overlapping queue walks on one project clear each other's wait flag; count waits. |
| 15 | PAN-5917 | S | high | ok |  |  | triggerMerge can run the same issue twice when calls overlap; add a synchronous same-issue in-flight guard. |
| 15 | PAN-5999 | S | high | ok |  |  | Close-out can't find a PR on another branch that closes the issue, so issues fixed in a sibling PR never finish close-out. |
| 15 | PAN-6113 | M | high | ok |  |  | Verification's merge-main commit plus review push cancels in-flight PR CI (23 of 69 cancellations); merge only when needed. |
| 15 | PAN-6129 | M | high | ok |  |  | Resumed agents reuse launch-time isolation policy; post-reboot reviewers still recreate .git/config.lock; security fixes miss them. |
| 15 | PAN-6339 | S | high | ok |  |  | PR watch reports checks passed before CI creates its jobs and counts cancelled runs as failed; watchers act at the wrong time. |
| 15 | PAN-6464 | M | high | ok |  |  | Advisory CodeRabbit feedback lands after approval, so every PR re-pushes and pays a second verify, review and CI cycle. |
| 16 | PAN-4511 | S | high | ok |  |  | pan spawn starts its worker pane with argv '--model <m>' and no harness binary, so foreman item workers never launch |
| 16 | PAN-6000 | S | high | ok |  |  | 6 CodeRabbit findings (3 major) on merged PAN-5966 UAT fix: overlapping promotes, unresolved contributions, teardown lock waits. |
| 16 | PAN-6007 | S | high | ok |  |  | pan done can push a half-rebased HEAD (fix in PR #5993); --ours keeps main's .pan copy in a rebase, dropping planning edits. |
| 16 | PAN-6008 | S | high | ok |  |  | Refused pan tell (open dialog) is never redelivered and its backup is named .delivered; handoff reports to the Flywheel were lost. |
| 16 | PAN-6012 | M | high | ok |  |  | Remote Fly kickoff pasted but never submitted after echo-confirm 502; machine billed idle 16h. Confirm turn start, read remote liveness. |
| 16 | PAN-6077 | S | high | ok |  |  | Security follow-up to PAN-5986: agent tokens can list every pending request; conversation delivery dir not bound to its id. |
| 16 | PAN-6087 | S | high | ok |  |  | pan conversations archive always fails 'Missing origin' (route ignores internal token); retried pan handoff spawns a duplicate session. |
| 16 | PAN-6099 | S | high | ok |  |  | Peer dashboard with own OVERDECK_HOME reuses shared 'overdeck' tmux socket and rewrites its global HOME; agents could get wrong home |
| 16 | PAN-6111 | S | high | ok |  |  | CI: move typecheck out of build so bare-host-linux starts ~2.6 min earlier; saves ~3 min per run only together with PAN-6112. |
| 16 | PAN-6112 | M | high | ok |  |  | CI: split test-e2e (12.4 min critical path) into parallel jobs with the frontend subset sharded x2; pairs with PAN-6111. |
| 16 | PAN-6114 | M | high | ok |  |  | Bookkeeping-only .pan pushes restart PR CI and move HEAD under verification (19 of 69 cancellations); batch them, relax task done push rule. |
| 16 | PAN-6123 | XS | high | ok |  |  | Isolation read-deny names old browser-profiles path; real profiles dir (cookies) is readable by isolated agents. One-line fix + test. |
| 16 | PAN-6125 | M | high | ok |  |  | Follow-ups to closed PAN-6110: hook install follows symlinks, transient git-dir names leave placeholders (MERGE_HEAD). Overlaps PAN-6002. |
| 16 | PAN-6176 | M | high | ok |  |  | Cap concurrent background child processes so spawn bursts queue instead of starving the event loop; critical spawns exempt. |
| 16 | PAN-6255 | S | high | ok |  |  | CLIProxy client key is a source constant and CORS is *, so a web page could reach the model OAuth sidecar; mint a per-install key. |
| 16 | PAN-6256 | S | high | ok |  |  | OpenCode ACP control server on loopback has no password or Host check; any local page or agent can list and create sessions. |
| 16 | PAN-6257 | S | high | ok |  |  | File-chooser staging and drop routes still check a path then read it (symlink race); apply the #6245 open-handle fix to both. |
| 16 | PAN-6282 | M | high | ok |  |  | Isolated agent token reads any conversation (messages, diffs, streams); fence conversation reads to the agent's own issue. |
| 16 | PAN-6283 | M | high | ok |  |  | MCP OAuth approval card binds nothing about the requester; one click gives a LAN caller an operate token. Require code entry. |
| 16 | PAN-6284 | S | high | ok |  |  | Isolated agent can commit .claude/settings.json into a forwarded --cwd subdir; deny **/.claude writes, no pre-trust of subdirs. |
| 16 | PAN-6335 | S | high | ok |  |  | Prod sign-in confirm page hands off to the native app by meta-refresh; Android Custom Tabs may block it. Verify on a device now. |
| 16 | PAN-6543 | M | high | ok |  |  | 15 unsettled CodeRabbit findings on merged PAN-630 ACLs, several Major (stale member streams, unchecked stop result). |
| 17 | PAN-5833 | M | high | ok |  |  | 18 unsettled CodeRabbit findings (6 major) on the merged boot resume dialog: stop-during-startup block, incident overwrite. |
| 18 | PAN-5381 | S | high | ok |  |  | Dashboard main thread: findProjectByPath runs realpathSync on every project root per call (10.8% of profile); cache roots once. |
| 18 | PAN-5899 | S | high | ok |  |  | Merged-PR guard gaps after #5861: /trigger route still refuses follow-ups, ancestor heads count as follow-ups, journal prefix. |
| 18 | PAN-5913 | S | high | needs-refinement |  |  | Polyrepo merge run that finds no changed repos ends with no merge.completed or merge.failed; journal outcome undecided. |
| 18 | PAN-6009 | S | high | ok |  |  | UAT promote follow-ups from the #6003 review: abandon/resume race (re-check then 409), two untested guards, no-head batches. |
| 18 | PAN-6423 | S | high | ok |  |  | pan task done counts Item: trailers on main from other issues, so an item closes with no branch work; count origin/main..HEAD only. |
| 19 | PAN-4544 | S | high | ok |  |  | /api/costs/stream blocks the event loop ~1.6 s per poll with a sync scan of a 386 MB events.jsonl |
| 19 | PAN-5969 | S | high | ok |  |  | Hook heartbeats that time out stay buffered until the agent next fires a hook, so runtime state goes stale on a busy dashboard. |
| 19 | PAN-5971 | S | high | ok |  |  | heartbeat-hook appends a sessions.json line per tool call (files up to 9 MB); dedupe while keeping the restart-recovery signal. |
| 19 | PAN-5972 | M | high | ok |  |  | Dashboard still forks ~900 children a minute (checkpoint reconciliation, readBranchWithGit, listings, docker, du); target 150. |
| 19 | PAN-6084 | S | high | ok |  |  | GET /api/prerequisites probes bwrap/socat (sha256, up to 5x10s pkg-manager probes) per request even when isolation is unused. |
| 19 | PAN-6094 | M | high | ok |  |  | Unpriced models record no cost event at all (~524k requests lost); record tokens with cost null + priced:false and re-price later |
| 19 | PAN-6115 | S | high | ok |  |  | Verification installs twice; the redundant install gate waits for admission (p90 497 s when queued); drop it or skip admission. |
| 19 | PAN-6116 | S | high | ok |  |  | Incremental tsc (per-worktree tsbuildinfo) for local typecheck lanes; reruns drop from ~128 s and free host CPU for agents. |
| 19 | PAN-6128 | M | high | ok |  |  | History load parses the whole transcript; 89 MB takes 11-26 s and the 20 s fetch fails. Read the window from the end, index offsets. |
| 20 | PAN-4551 | L | high | ok |  |  | Upgrade all Effect packages from 4.0.0-beta.73 to stable 4.0.0; run after the verification bundle merges. TENET-10: supervised |
| 20 | PAN-5970 | M | high | ok |  |  | Conversation list builds re-read ~200 non-live rows each time; cache per-row reads so the first list after a reload is under 3 s. |
| 20 | PAN-6016 | S | high | ok |  |  | Archive remote-lane stand-ins locally when the owner archives them, so the 2 s list refresh stops reading 23 hidden rows. |
| 20 | PAN-6088 | M | high | ok |  |  | Reaper follow-ups from #6085: overlapping passes after Cloister restart, reviewer dispatch on closed issue, error surfacing |
| 20 | PAN-6210 | S | high | ok |  |  | 8 CodeRabbit findings on merged PAN-6196: isolation Settings save can drop sibling agents values and shows values the launcher ignores. |
| 20 | PAN-6258 | XS | high | ok |  |  | Lane stop checks provenance on one name but acts on the conv-stripped name, so lane conv-foo could stop lane foo; low severity. |
| 20 | PAN-6285 | S | high | ok |  |  | Fork PR named feature/<issue> drives the review pipeline and can become the stored PR; require head.repo equal the project repo. |
| 20 | PAN-6286 | S | high | ok |  |  | Agent message routes default sender to operator, bypassing the worker-pane guard and closing pan ask; derive sender from token. |
| 20 | PAN-6287 | XS | high | ok |  |  | Memory hook routes take project/workspace/issue from the body, letting an agent read or write another workspace's memory. |
| 20 | PAN-6332 | S | high | ok |  |  | Agent-driven browser tabs can open account.overdeck.ai and GitHub OAuth authorize pages; add navigation-policy deny rules. |
| 20 | PAN-6334 | S | high | ok |  |  | resolveSignIn runs before the #6314 confirm step, so an abandoned sign-in still creates users rows; resolve only after confirm. |
| 20 | PAN-6504 | XS | high | ok |  |  | Negative 'harness not installed' result is cached for the process life; spawns fail after install until dashboard restart. |
| 20 | PAN-6556 | M | high | ok |  |  | Closed gauntlet runs leave ~100 Codex app-servers alive (~11 GiB RAM), starving other projects' test gates. Needs safe close-and-release. |
| 20 | PAN-6595 | M | high | ok |  |  | Codex workers get an Anthropic model without --model, then hang as running with no report; with one, they cannot commit (.git read-only). |
| 21 | PAN-6494 | S | high | ok |  |  | 8 CodeRabbit findings (2 Major) on merged PAN-6481 lanes memo fix: read failures cached as valid, stale builds eat the next deadline. |
| 21 | PAN-6499 | S | high | ok |  |  | 5 CodeRabbit findings on merged PAN-6461 PR #6498: hook records first-write cost keys against an unverified archive replacement. |
| 21 | PAN-6502 | S | high | ok |  |  | 7 Minor CodeRabbit findings on merged PAN-6483 PR #6501: git-dir-fs fast-path fingerprint misses upstream/remote refs and inherited config. |
| 21 | PAN-6539 | S | high | ok |  |  | 8 CodeRabbit findings (5 Major) on merged PAN-6514 merge gate: check not bound to merging artifact, bad values disable enforcement. |
| 22 | PAN-4675 | S | critical | ok |  |  | One transient gh label timeout aborts post-merge lifecycle; merge door replies Already merged, so the issue can never close. |
| 23 | PAN-4705 | S | high | ok |  |  | quality-gate-admission test leaks a poller past afterEach rmSync; unhandled ENOENT fails unrelated PR CI shards. |
| 24 | PAN-6093 | S | high | needs-refinement |  |  | Agent tokens lack read:costs yet get cost fields on /ws/rpc and SSE; policy (allow vs redact) is undecided in the issue |
| 24 | PAN-6117 | XS | high | ok |  |  | Quality-gate log mixes admission wait with run time; record waitMs and runMs separately so queue tuning can be measured. |
| 24 | PAN-6205 | S | high | ok |  |  | GPT/Kimi Claude Code cost events lack requestId and dedup on source_file: 1 event kept per transcript, 2,001 undercounted. |
| 24 | PAN-6301 | S | high | ok |  |  | Invert the isolated-token /ws/rpc method restriction to default-deny, matching the HTTP fence, so new RPCs start closed. |
| 24 | PAN-6302 | XS | high | ok |  |  | Pin ORDER_GET_PATH in the isolated-agent fence to the exact order-book read routes so a new /api/orders/<word> GET is not opened. |
| 25 | PAN-6561 | XS | high | ok |  |  | Flaky admission test misses its 4 s real-time drive budget under load; reddens unrelated PRs' CI shards. Small budget/fake-time fix. |
| 25 | PAN-6586 | M | high | ok |  |  | Convert 17 sleep-then-assert waits in 12 test files to eventually()/fake timers; each is a CI flake. Needs PAN-6580 helper. |
| 25 | PAN-6587 | M | high | ok |  |  | Move 13 elapsed-time assertions (11 files) out of the 5 s unit run or onto fake time; flake source. Needs PAN-6580 ratchet. |
| 26 | PAN-4555 | XS | medium | ok |  |  | Date gate passed 2026-12-01: raise gemini-4-argon and gemini-4-carbon pricing rows to list rates; costs read at half today. |
| 26 | PAN-4572 | M | medium | ok |  |  | Residual re-render offenders PAN-4560 profiled but left: unmemoized deck rows, App 5 s poll, clock/selector identity bugs. |
| 26 | PAN-6340 | S | medium | ok |  |  | Superseded review runs leave a review.md with a Verdict line the journal never recorded; mark superseded runs and stamp verdicts. |
| 27 | PAN-5962 | S | medium | ok |  |  | vault-service: a cycle that resumes after stopVaultService recreates and starts a sync loop, which later runs beside the new one. |
| 27 | PAN-6623 | S | medium | ok |  | PAN-6621 | PAN-6621 excluded the left-column divider spec from CI; fix its geometry/pointer flakes over 40 runs and remove the exclusion marker. |
| 28 | PAN-4217 | S | critical | ok |  |  | vbrief-ac gate reads AC statuses nothing writes; plans with nested ACs fail verification and pan done with no verb to clear it |
| 30 | PAN-4708 | M | high | needs-refinement |  |  | docs.json nav is a hot file: concurrent docs PRs conflict, each costing a merge-main and re-review. Pick a fix option first. |
| 30 | PAN-6124 | M | high | ok |  |  | Low-severity browser-stream follow-ups after PAN-6038: prompt focus, unbounded input, viewer caps. Item 6 must land before P6 agent access. |
| 30 | PAN-6288 | M | high | ok |  |  | Grouped low-severity hardening: side-effecting GET, usage fan-out as operator, guard path normalising, viewer cookie SameSite. |
| 30 | PAN-6303 | S | high | ok |  |  | Order-book read tools pass ?project=, so an agent can read any project's order books; scope to the caller or document it. |
| 30 | PAN-6333 | XS | medium | ok |  |  | Pin that the sign-in confirm endpoint rejects a request with no Origin header; behavior is correct today, only the test is missing. |
| 32 | PAN-3050 | S | high | ok |  |  | Reaper's full-stack tier never fires for any project: it JSON-parses Docker's label string, so compose project is always undefined. |
| 32 | PAN-3566 | XS | critical | ok |  |  | Test-role launcher execs claude with no user prompt, so the role boots an idle REPL — the deterministic producer of zombie test agents. |
| 32 | PAN-5537 | M | high | ok |  |  | Nothing emits review.approved, so the test role and browser UAT never run after review approval; re-emit it or retire the step. |
| 33 | PAN-6064 | S | high | ok |  |  | Browser host (merged #6061): orphan-Chromium cleanup kills by args substring and the host lock is not atomic. |
| 33 | PAN-6119 | S | high | ok |  |  | PAN-6058 review follow-ups: idle-check vs restart race kills a starting turn; Codex login identity falls back to literal 'oauth'. |
| 33 | PAN-6120 | M | high | ok |  |  | PAN-6057 follow-ups: Cancel scope, staggered resumes with PSI check, ACP 429 over-detection, deacon nudge overlap; S4 merged. |
| 35 | PAN-3524 | M | critical | needs-refinement |  |  | A server-owned --changed verification loop relaunches through deacon freeze, review abort, pause and operator stop; peaked at 78 workers. |
| 36 | PAN-4166 | S | critical | ok |  |  | write-sequence replays every superseded sequence commit and dies on an old one, so the ranked order never reaches origin/main |
| 38 | PAN-3946 | S | critical | ok |  |  | Review request treats an APPROVED review on an older commit as "already passed"; newer commits ride an old approval |
| 38 | PAN-5632 | S | high | ok |  |  | Verification calls a target-branch merge with extra edits synced, so a pass is adopted for unverified edits; compare merge-tree. |
| 39 | PAN-2954 | XS | critical | ok |  |  | postMergeLifecycle refuses GitLab projects |
| 40 | PAN-6024 | S | high | ok |  |  | pan conversations archive (and likely other CLI POSTs) fail 'Missing origin'; exempt internal-token requests. Cause verified. |
| 40 | PAN-6571 | S | high | ok |  |  | Backlog sequencer takes process.cwd() as project root, so a dashboard run from a workspace commits sequence.md to its feature branch. |
| 41 | PAN-6023 | S | high | ok |  |  | Fresh install: first Claude Code agent stalls on the first-run trust screen while the dashboard reports ready; prompt never lands. |
| 41 | PAN-6091 | M | medium | ok |  |  | events.jsonl has 180,777 byte-identical duplicate rows (~$12.4k phantom); archive append is not idempotent across processes |
| 42 | PAN-6025 | S | high | ok |  |  | Fresh install shows a red Linear 'API key not found' error because the built-in default sets trackers.primary to linear. |
| 43 | PAN-4240 | S | critical | ok |  |  | Reaper rm -rf's workspaces of closed issues: unmerged polyrepo branches, and (Nov 4) untracked evidence after a merged MR. |
| 44 | PAN-3565 | M | critical | ok |  |  | Failed review spawn wedges 'starting', and an all-lanes infra failure is synthesized as a real CHANGES REQUESTED verdict. |
| 45 | PAN-3554 | M | critical | needs-refinement |  |  | Red main has no mechanical owner: it hid for ~5h because the merge gate renders red main as an empty queue, not an alarm. |
| 46 | PAN-3532 | S | critical | ok |  |  | CI runs only a hand-picked slice of the frontend suite, so main stayed red on frontend for hours while every run reported green. |
| 46 | PAN-6132 | L | high | ok |  | PAN-6131, PAN-6129 | Isolation stays off until a sandboxed agent runs plan to merge-main with zero operator prompts; needs an E2E test over SSH remotes. |
| 47 | PAN-4241 | XS | high | ok |  |  | computeWorkspaceRepoRoots joins an absolute repoPath, so polyrepo repos named unlike their path (fe/frontend) are skipped by pan task done. |
| 48 | PAN-5167 | S | critical | ok |  |  | Post-merge lifecycle refuses forever on one transient GitHub fetch failure; agent stays running and close-out is blocked. |
| 49 | PAN-6083 | M | high | ok |  |  | Polyrepo close-out rm -r's the wrapper after git worktree remove fails, leaving stale worktree entries in every member repo. |
| 50 | PAN-3085 | XS | critical | needs-refinement |  |  | Review feedback is written to .overdeck/feedback but agents and the deacon merge gate are pointed at a nonexistent .pan/feedback. |
| 51 | PAN-3653 | M | critical | ok |  |  | A strike blocked on red main has no owner that wakes it when main goes green; the session stays alive so recover refuses it. |
| 52 | PAN-6082 | M | high | ok |  |  | DoD gate never reads a GitLab MR's merge commit, so close-out skips rows 6 (on main) and 8 (deployed) for every GitLab issue. |
| 53 | PAN-3805 | S | critical | needs-refinement |  |  | Codex idle poke spawns codex exec instead of the app-server door; failed sends still tick the counter and pause healthy agents |
| 54 | PAN-5139 | M | critical | ok |  |  | pan reload refuses both generations when the pan shim points at the non-live generation; deploys stall. |
| 55 | PAN-3560 | M | critical | ok |  |  | PTY supervisor overloads under concurrent review convoys; fleet-wide 502 'input echo confirmation failed' kills resumes and feedback. |
| 57 | PAN-4439 | S | high | ok |  |  | CI relay has no backstop for webhooks missed during pan reload; red test jobs never reach the agent, PRs stall |
| 58 | PAN-4392 | XS | high | ok |  |  | pan task done accepts an Item: trailer from another issue's merged commit (history-wide grep); gate passes with no evidence |
| 59 | PAN-3500 | S | critical | ok |  |  | A review sub-role edited seven tracked files after writing its report and the changes were auto-committed into the feature history. |
| 60 | PAN-3313 | S | critical | ok |  |  | A transient upstream stream error benches CLIProxy's only auth: ~70% of GPT-routed inference 503s with a message that blames credentials. |
| 61 | PAN-6393 | L | high | ok | ✓ |  | Epic: make pickup honour hard dependencies and conflict zones, then rework Backlog/Home. Children #6394-6398 filed with PRD. |
| 62 | PAN-4391 | S | high | ok |  |  | pan worker run fails in polyrepo workspaces because the root is not a git repo; delegation is broken for MYN |
| 63 | PAN-6394 | L | high | ok |  |  | Sequence schema v2: conflict zones, edges as the one dependency form, no informs, cycle refusal, 1..N ranks; sequencer prompt. |
| 64 | PAN-6395 | L | high | ok |  | PAN-6394 | Pickup (selectStartable, pan backlog next, Flywheel, autonomous gate) refuses issues with open hard deps or a busy conflict zone. |
| 66 | PAN-2706 | M | high | needs-refinement |  |  | Ghost test sessions absorb every test dispatch |
| 67 | PAN-5228 | S | high | ok |  |  | Advisory CodeRabbit journal entries land last and hide stalled reviews from recoverStalledReviews and other last-entry readers. |
| 68 | PAN-5661 | S | high | ok |  |  | Issue panel says 'Nothing needs you yet' while the Flywheel holds the issue as needs-you; read needsYouIssueIds in StatusNarrative. |
| 68 | PAN-5823 | S | high | ok |  |  | pan hygiene --fix-safe deletes remote branches by name match alone; check tip equals merged headRefOid before deleting. |
| 69 | PAN-4550 | XS | medium | ok |  |  | Two unit tests read host state (DASHSCOPE_BASE_URL, git-ignored .map files), so pan release check reports false reds locally |
| 70 | PAN-4566 | S | high | ok |  |  | A failed replayEvents leaves the coordinator un-bootstrapped; tab defers live events with no banner. PAN-4559 fallback has landed. |
| 70 | PAN-5653 | S | high | ok |  |  | 3 CodeRabbit findings on merged PAN-5648; 2 Major: stack lock does not fence a stale holder, file-lock release can delete a new lock. |
| 71 | PAN-5193 | XS | high | ok |  |  | PRD-first gate reads a short main stub before the full workspace draft and refuses finalize for epic children. |
| 72 | PAN-2940 | M | critical | ok |  |  | Three red-mains in one day from direct-push series bypassing PR CI |
| 72 | PAN-6193 | M | high | ok |  |  | 11 CodeRabbit findings (7 Major) on merged PAN-4593 Semgrep Platform: token leaks to child envs, secret-redaction YAML gaps. |
| 73 | PAN-3708 | M | critical | ok |  |  | pan strike dies at git worktree list on a polyrepo wrapper — the urgent-strike escape hatch is unavailable for MYN-class projects. |
| 74 | PAN-3605 | XS | high | ok |  |  | Supply chain: lint-effect-diagnostics npx fell back to the registry and ran a squatted unscoped package; pin the scoped local bin. |
| 75 | PAN-5133 | M | high | ok |  |  | pan pause cannot hold a planned issue whose deferred work-agent start is retried; no operator door to stop it. |
| 76 | PAN-4792 | S | high | ok |  |  | Paste guard only knows numbered menus; a failed paste presses Enter into unnumbered selects, silently setting defaultMode=auto. |
| 77 | PAN-3557 | S | critical | ok |  |  | Post-merge label writes have no retry; a 403 hides a merged issue from the verify-on-main sweep while lifecycle reports success. |
| 78 | PAN-3543 | S | critical | ok |  |  | Completed-handoff agents are unstartable: start, --fresh and reset-session all refuse while the refusal itself recommends --fresh. |
| 79 | PAN-5808 | M | high | ok |  |  | Follow-ups to the merged #5696 tracker-text trust fix: Linear/Jira author mapping, discussion sync, App identity, titles, docs. |
| 80 | PAN-3314 | M | critical | ok |  |  | One cgroup holds every agent pane, so a single hungry agent inflates the unit and oomd kills the whole fleet — twice now. |
| 81 | PAN-5996 | M | high | ok |  |  | Isolated agents still read the operator gh token; mint a repo-scoped push credential per agent, then deny the gh config dir. |
| 82 | PAN-5636 | S | medium | ok |  |  | UI follow-up to PAN-5633: row state word and composer notice (with Hand off) for failed Codex turns; needs 5633's providerError.kind. |
| 82 | PAN-5997 | M | medium | ok |  |  | Isolated agents can reach any loopback service (CLIProxy, Traefik API); add a port filter that allows only the dashboard port. |
| 82 | PAN-6159 | M | medium | ok |  |  | Skills page GET/PUT /api/skills/overrides takes 4-74 s on a busy dashboard (threadpool queueing); 230 ms standalone. Cache the catalog. |
| 82 | PAN-6213 | M | medium | ok |  |  | Stage remounts the visible pane on a split; composer loses focus and the last ~300 ms of typing, including on agent browser_open reveals. |
| 83 | PAN-3234 | S | critical | needs-refinement |  |  | Agents freeze indefinitely on blocking choice menus and no health surface notices; the detector is wired only to delivery refusal. |
| 83 | PAN-5642 | M | medium | ok |  |  | Plan-action endpoints accept approval without matching toolUseId; a stale dialog can approve a plan the operator never reviewed. |
| 83 | PAN-5998 | S | medium | needs-refinement |  |  | Uncredentialed loopback requests relayed by a local proxy are judged by the relay; relay identification rule still undecided. |
| 84 | PAN-6002 | M | medium | needs-refinement |  |  | Isolated agents can add new top-level files to the shared git dir; a plain deny breaks git, so the fix approach is still open. |
| 84 | PAN-6490 | S | medium | ok |  |  | Isolation exclude block written to shared info/exclude leaks into a worktree added later; could hide a real .gitmodules from git status. |
| 85 | PAN-5668 | S | medium | needs-refinement |  |  | Suspected: same-name recreated Codex/ACP/Kimi convs serve old transcript by tmux name; verify, then filter by createdAt |
| 85 | PAN-6004 | XL | high | ok | ✓ |  | Epic, isolation layer 2: no operator-authority process runs, installs or builds agent-writable files; layer 1 (#5754) merged. |
| 86 | PAN-3118 | S | critical | needs-refinement |  |  | Model-specific quota exhaustion is invisible everywhere but the pane: four planning agents read 'running' at $0.00 with no fallback. |
| 88 | PAN-3100 | S | critical | ok |  |  | The test role evaluates the dirty working tree, so a live work agent's uncommitted edits are recorded as the issue's test failure. |
| 89 | PAN-4213 | M | high | ok |  |  | Merge-train follow-ups from #4066 (merged): stamp-vs-pin mismatch, reset --keep can strand agent commits, fetch retry, tests |
| 90 | PAN-5263 | M | high | ok |  |  | Pipeline membership sees zero open overdeck issues: the App token lacks issues permission and the gh fallback never runs. |
| 91 | PAN-5909 | XS | high | ok |  |  | Re-review refusal hint omits the dirty polyrepo member; drop a test-only export. PAN-5881 merged, so unblocked. |
| 91 | PAN-6102 | S | high | ok |  |  | Two plan-usage 401 paths never set httpStatus, so they skip the 6h park and hit providers every 15 min; small fix with tests. |
| 93 | PAN-3043 | S | critical | needs-refinement |  |  | Provider health is probed only at spawn, so a mid-run 403 quota refusal leaves an agent 'running' for days holding a slot. |
| 94 | PAN-1824 | S | high | ok |  |  | Fix flaky main CI: fake timers + @slow exclusion for real-timer test family |
| 94 | PAN-2421 | XS | high | ok |  |  | Server route and CLI tests time out under CI load on unrelated PRs; 7 tests now quarantined. Root-cause the contention. |
| 95 | PAN-2932 | S | high | ok |  | PAN-2337 | intermittent dashboard boot wedge between Cloister start and ReadModel bootstrap leaves :3011 unbound (Bad Gateway) after pan reload |
| 95 | PAN-5810 | M | high | needs-refinement |  |  | Containerized dashboards still trust every peer on attached networks; needs a decision among 3 options before work. |
| 95 | PAN-6572 | S | high | ok |  |  | Pipeline membership rejects projects with only issue_prefixes (Missing issue_prefix), so Linear-routed projects never join the pipeline. |
| 97 | PAN-2337 | XS | critical | ok |  |  | Reload/build atomicity: an in-place `npm run build` under a live dashboard breaks new PTY-supervisor spawns until restart |
| 97 | PAN-6026 | S | medium | ok |  |  | Create summary fork and Hand off stay on the original conversation, so follow-ups typed during a slow fork land in the wrong one. |
| 97 | PAN-6158 | S | medium | ok |  |  | Project home Needs-you rows for Flywheel items repeat the bare issue id as title; show needs-you text. Same family as PAN-6118/6130. |
| 98 | PAN-6293 | XS | medium | ok |  |  | Read ChatGPT's /mcp refusal entry on a live connect; close if it is the version probe, else fix per spec. |
| 98 | PAN-6384 | XS | medium | ok |  |  | Follow-up to merged PAN-6382: measure PRD document-variant open latency (NFR-1) in a browser; lower the limit if 5 s is missed. |
| 100 | PAN-2957 | XS | high | ok |  | PAN-2337 | npm run build intermittently produces stale frontend bundles |
| 102 | PAN-2758 | S | critical | needs-refinement |  |  | Provider capacity error silently zombies a spawned agent: willRetry=false, turn reported completed, state stays status=running forever |
| 103 | PAN-2817 | M | high | needs-refinement |  |  | Idle-at-prompt work/review agents are never redriven: gpt-5.6-sol sessions stop at the composer mid-task and sit for hours |
| 104 | PAN-5943 | S | high | ok |  |  | Sprites exec puts base64 credentials in the WebSocket URL, now on main; move secrets to exec stdin. Needs live stdin-frame check. |
| 105 | PAN-5936 | S | high | ok |  |  | Hardening follow-up to PAN-5814: swap the review-free .pan/ blocklist for an allowlist in the merge door and pre-sync writer. |
| 105 | PAN-6103 | S | high | ok |  |  | deduplicateEvents can drop cost lines (malformed/partial, no fsync, rename-window appends); simplest fix deletes the unused route. |
| 106 | PAN-2569 | XS | critical | ok |  |  | planning finalizes (issue→planned) but work agent does not auto-spawn |
| 107 | PAN-4269 | M | high | ok |  |  | macOS conversations hang on 'Working…'/'waiting for transcript'; governor ruled out, root cause unknown (delivery or transcript find). |
| 108 | PAN-3811 | M | high | ok |  |  | The PAN-3809 emergency strike prunes BuildKit unconditionally; inventory, bounded reclaim door and retention floor are still missing |
| 109 | PAN-2179 | S | high | needs-refinement |  |  | relaunch can leave a zombie agent |
| 110 | PAN-2169 | S | high | needs-refinement |  |  | kimi agent silently frozen at 100% ctx (no thrown overflow error) not caught by CONTEXT_OVERFLOW_PATTERNS |
| 112 | PAN-3697 | XS | high | ok |  |  | Deployed dashboard PATH omits Bun, so verification workers hit 'bun: not found' before the required install gate. |
| 113 | PAN-3633 | S | high | ok |  |  | Strike workspaces spawn without @types, so the contract's own typecheck gate fails and agents abort reporting a false red main. |
| 114 | PAN-4420 | S | high | ok |  |  | npx @overdeck/core on native Windows serves 404 for every page: static root is built from a URL path |
| 116 | PAN-4418 | S | high | ok |  |  | vault join fails on native Windows: core.autocrlf=true rewrites the VAULT-FORMAT marker; blocks Windows continue flow |
| 117 | PAN-3040 | S | critical | ok |  |  | pan strike is monorepo-shaped end to end and fails immediately on polyrepo projects; same defect as PAN-3708. |
| 119 | PAN-1618 | S | high | ok |  |  | Substrate: work-spawn docker-health gate has no autonomous recovery |
| 120 | PAN-3916 | M | high | ok |  |  | Session pointers go stale after rollover + crash recovery; issue view and pan tell confirmation track a dead transcript |
| 121 | PAN-3900 | S | high | ok |  |  | Docker bridge pool exhausted by orphaned workspace networks; pan start fails; bridge-pool patrol only warns |
| 122 | PAN-3793 | S | high | ok |  |  | resolveIssuePullRequestRef probes only feature/ and strike/ names, so close-out cannot find a merged PR on a descriptive branch |
| 125 | PAN-2333 | M | high | ok |  |  | feat: handle codex weekly-quota exhaustion gracefully |
| 125 | PAN-5705 | S | high | ok |  |  | AI status review passes its prompt via exec input, which async exec ignores; every review waits 120 s and falls back to the template. |
| 126 | PAN-4184 | S | high | needs-refinement |  |  | --no-deacon on the host port is refused as a peer after the old server stops, so the escape hatch may leave no dashboard; fix unpicked |
| 128 | PAN-2763 | S | high | ok |  |  | Workspace node_modules is symlinked to the primary repo, breaking test resolution |
| 128 | PAN-3579 | M | high | ok |  |  | Workspace page Pull/Run/Open and palette activate send no CSRF token, so they 403 now; ~20 more bare-header mutations at risk. |
| 131 | PAN-4453 | XS | high | ok |  |  | runtimes/codex.ts uses homedir() not OVERDECK_HOME; isolated homes write thread ids into the real ~/.overdeck |
| 132 | PAN-2106 | S | high | ok |  |  | pan strike workspace setup leaves broken partial workspace + false 'spawned' success (git-lock race) |
| 133 | PAN-6398 | M | medium | ok |  | PAN-6394, PAN-6395 | Add to order book on an epic builds the book from its sub-tree in build order, conflict zones chained, with a preview first. |
| 134 | PAN-6396 | L | medium | ok |  | PAN-6395 | Backlog page redesign (mockup first): pipeline-first rows with one pickup reason each, focus graph, in-place dependency edits. |
| 135 | PAN-6397 | M | medium | ok |  | PAN-6396 | Project Home shows the shared backlog view under the pipeline, sortable and clickable; reuses the PAN-6396 component. |
| 136 | PAN-2680 | M | high | ok |  |  | pan close: Docker teardown silently skips a running stack in multi-repo projects (MYN), aborting close-out |
| 137 | PAN-4419 | S | high | ok |  | PAN-4418 | pan vault resume cannot spawn claude on native Windows (ENOENT, needs shell/.cmd resolution); --no-launch works |
| 138 | PAN-3734 | S | high | ok |  |  | Completed swarm slot reuse can start a new item from a stale polyrepo branch — silent wrong-parent work. |
| 139 | PAN-3621 | M | high | ok |  |  | pan start intermittently dies resolving a chunk graph spliced across two builds — importer from primary dist, path in the live generation. |
| 140 | PAN-3555 | S | high | ok |  |  | pan start without --fresh silently abandoned an intact 7.5MB warm session, violating the warm-by-default contract. |
| 140 | PAN-6027 | S | medium | ok |  |  | Handoff document records the installed package dir as the source cwd instead of the conversation's project directory. |
| 140 | PAN-6072 | M | medium | needs-refinement |  |  | deriveState calls a live planner or planning-only commits 'working', filling Work lane and in-flight slots; contract decision needed. |
| 141 | PAN-3498 | S | high | ok |  |  | write-sequence pins in-pipeline ranks without renumbering, so the persisted sequence carries duplicate ranks and gaps. |
| 142 | PAN-3496 | XS | high | ok |  |  | A review convoy member blocked on an operator AskUserQuestion about review depth; review agents must decide and record, not ask. |
| 143 | PAN-3081 | S | high | ok |  |  | The agent git guard is PATH-based and an agent stripped it unprompted to get past a false block; a control the agent can remove isn't one. |
| 144 | PAN-2627 | S | high | ok |  |  | Linear poller is blind after cycle rollover |
| 145 | PAN-6348 | S | medium | ok |  |  | Handoff mode refuses non-git cwds though summary fork works there, and the 400 is neither logged nor shown in the dashboard. |
| 146 | PAN-2165 | XS | high | ok |  |  | pan close: close-issue phase reports success but leaves issue OPEN / wrong labels (remove-label aborts on absent label; no-vBRIEF trans… |
| 147 | PAN-2905 | S | high | ok |  |  | Dashboard steady-state CPU ~50% keeps API responses at 0.5-1.5s |
| 149 | PAN-2379 | S | high | ok |  |  | dependency install is warn-only + 60s timeout → false verify failures against empty node_modules (blocks swarm convergence) |
| 150 | PAN-6557 | M | medium | ok |  |  | Home Get set up card hands out pan install commands; should install Herdr (and tmux via Homebrew) itself as a server job. |
| 150 | PAN-6582 | L | medium | ok |  |  | Burn down src/dashboard/server wall-clock waits (82 files, 202 lines) to eventually()/fake timers. After PAN-6580. |
| 150 | PAN-6583 | L | medium | ok |  |  | Burn down src/lib wall-clock waits (81 files, 209 lines) to eventually()/fake timers; lowers CI flake risk. After PAN-6580. |
| 150 | PAN-6584 | L | medium | ok |  |  | Burn down tests/ wall-clock waits (90 files, 190 lines) to eventually()/fake timers. After PAN-6580. |
| 150 | PAN-6610 | M | medium | ok |  |  | Browser Back skips the opener after a browser pane opens; push one entry per user navigation and restore panes on Back/Forward. |
| 150 | PAN-6612 | M | medium | ok |  |  | Restore the activity feed beside every view, with saved width and a mobile drawer, so operators can watch work while conversing. |
| 153 | PAN-4302 | M | high | ok |  |  | ~19 files exec gh directly, bypassing runGh: spend is unattributed and keeps hitting GitHub during quota pause. Follow-up to PAN-4291 |
| 154 | PAN-2080 | M | high | needs-refinement |  | PAN-2079 | External transports (email/Slack/push/TTS) still plausible; its stated dependency on the PAN-2079 Inbox spine is undercut by boot… |
| 155 | PAN-5048 | M | high | ok |  |  | Needs-you drops an unanswered AskUserQuestion seconds after its phone push; the phone shows 'already answered' with no card. |
| 155 | PAN-6588 | M | medium | ok |  |  | Triage tests the CI headroom reporter flags at ratio >=0.40; waits for PAN-6580 merge plus ten main CI runs of data. |
| 156 | PAN-1436 | S | high | ok |  |  | PAN-1419 follow-up: stale stopped-agent zombies still pollute dashboard list |
| 159 | PAN-3535 | S | high | ok |  |  | The drain/resume hold is re-derived from the caller's env each boot, so any restart from a clean shell silently drops it. |
| 160 | PAN-6585 | M | medium | ok |  |  | Replace wall-clock budgets in 4 browser e2e/playwright specs (60 lines) or mark them wall-clock-ok. After PAN-6580. |
| 160 | PAN-6589 | S | medium | ok |  |  | Decide CI shard maxWorkers and tmpfs temp dirs from PSI data; waits for PAN-6580 merge plus ten main CI runs. |
| 162 | PAN-3325 | S | high | ok |  |  | A fresh workspace ships an empty-but-present node_modules, so tooling silently resolves the parent repo's deps and gates go false-green. |
| 165 | PAN-3270 | S | high | ok |  |  | New workspaces arrive with empty node_modules and bun off the agent shell PATH, so the documented bun install remedy fails. |
| 166 | PAN-4487 | XS | high | ok |  |  | cleanAgentState whitelist drops foreman, modelSpawnKey, workspaceId on every state.json write; add fields + round-trip test |
| 167 | PAN-3257 | S | high | ok |  |  | Crash-resume leaves a stale PTY socket and drops supervisorEnabled from state.json, so every supervisor delivery fails afterwards. |
| 168 | PAN-3129 | M | high | ok |  |  | No symlink/TOCTOU containment on canonical writes under agent-controlled paths; a planted symlink redirects a server-side write. |
| 170 | PAN-4349 | S | high | ok |  |  | Agent-side GitHub reads prefer REST over GraphQL gh --json until PAN-4302 meters callers; protects the hourly quota |
| 171 | PAN-3062 | M | high | ok |  |  | The shared primary main worktree stacks several sessions' commits, so whoever pushes next ships everyone else's unverified work. |
| 172 | PAN-3048 | XS | high | needs-refinement |  |  | Pipeline auto-commit lands Overdeck's own .pan/drafts PRD into product feature branches; the exclusion list is duplicated and has drifted. |
| 173 | PAN-3032 | S | high | ok |  |  | Rebuild composes under overdeck-feature- while Traefik labels name myn-feature- devnet, and traefik attaches are runtime-only. |
| 175 | PAN-3902 | S | high | ok |  |  | Verification gates inherit OVERDECK_* env from the dashboard, so host boot state (e.g. OVERDECK_NO_RESUME) can red any branch |
| 176 | PAN-4629 | M | high | ok |  |  | Fresh npx machine cannot pan start: no gh auth token fallback for the GitHub tracker, and registration derives the wrong issue prefix. |
| 178 | PAN-4577 | M | high | ok |  |  | Operator's facts didn't follow them to a new Mac: no importer for Claude auto-memory. PAN-3957 merged, so W9-W11 are unblocked. |
| 179 | PAN-3307 | XS | high | ok |  |  | commitlint scope-enum lists 11 scopes, 14 real ones are missing, and it still names the removed beads scope — trains everyone to ignore it. |
| 181 | PAN-2642 | XL | high | ok | ✓ |  | Cost strategy: waste detection over budget policing |
| 182 | PAN-1868 | XS | high | ok |  |  | Cost-bleed circuit breaker: progress-aware, always-on guard against runaway agent spend |
| 183 | PAN-4847 | S | high | ok |  |  | Remote reap silently skips review request when a background writer dirties a tracked file; pipeline stalls at PR-open. |
| 184 | PAN-1042 | S | high | ok |  |  | cost_events retention: 14 months of granular rows accumulating with ad-hoc partial deletions |
| 185 | PAN-4844 | S | medium | ok |  |  | Claude Code parser prices glm-*/qwen3* as Sonnet 4, ohmypi prices DashScope at $0; route both to custom rows. |
| 189 | PAN-3775 | S | high | ok |  |  | makeDbLive opens overdeck.db unmigrated; zero-table db poisons a vitest worker home and breaks later read-only audits. |
| 190 | PAN-3652 | XS | high | ok |  |  | No workflow_dispatch on ci.yml / state-plane-branches.yml, so an unverified main tip can never be verified and DoD row 6 blocks close-out. |
| 193 | PAN-3463 | S | high | ok |  |  | A legitimate empty-diff slot outcome can never pass item verify, so the slot wedges and blocks dispatch of remaining items forever. |
| 194 | PAN-3460 | S | high | ok |  |  | Per-item verify_commands that run the whole root suite make slot merge gates load-fragile and hold a patrol in flight for ~17 minutes. |
| 195 | PAN-3454 | M | high | ok |  |  | Cost hook rescans fork-copied parent history from byte 0 under the reviewer's id — fabricated cache-miss warnings and double-billed spend. |
| 197 | PAN-3306 | S | high | ok |  |  | Three layers disagree on how a strike rebases: the prompt instructs it, the launcher guard blocks it, sync-main resolves the wrong worktree. |
| 198 | PAN-3297 | S | high | ok |  |  | After a dashboard restart, delivery calls a healthy agent a zombie while resume calls it healthy; both classifiers can't be right. |
| 199 | PAN-3274 | S | high | needs-refinement |  |  | A test-role agent spawned and never ran a turn, holding an approved CI-green issue out of the merge gate behind a stale failed verdict. |
| 200 | PAN-5488 | S | high | ok |  |  | Plan dialog header Stop completes planning while footer Stop aborts to Todo; same label, opposite outcomes. |
| 200 | PAN-5544 | S | high | ok |  |  | Flywheel author/assignee rail hardcodes login eltmon in skill, role and vision; non-maintainer installs skip or ungate issues. |
| 200 | PAN-6611 | M | medium | ok |  |  | Indent and link conversation successors clearly; add persistent detach actions while preserving transcript and origin history. |
| 201 | PAN-5548 | XS | high | ok |  |  | CodeRabbit follow-up issues hard-code assignee eltmon; other operators' Flywheel gate never passes them. Sibling of PAN-5544. |
| 203 | PAN-4342 | M | medium | ok |  |  | Re-review rounds resume every lane on its own round-1 findings; give each round one fresh critic lane (Deft method) |
| 204 | PAN-3174 | S | high | ok |  |  | Polyrepo UAT stacks 504: Traefik labels carry the old myn- prefix, Traefik isn't on the overdeck-* devnet, and the fe port is wrong. |
| 205 | PAN-5674 | S | medium | ok |  |  | Chat renderer skips inlineCode, so backtick file paths never become chips; link inline code whose whole text is an existing path. |
| 205 | PAN-6089 | S | medium | needs-refinement |  |  | 4 minor CodeRabbit findings on merged PR #6085; items 1 and 2 overlap PAN-6088 (slot reset race, Docker-read docs). Dedupe first. |
| 205 | PAN-6175 | S | medium | ok |  |  | 9 CodeRabbit findings on merged PAN-6151 PR #6167; 1 Major: a failed checkpoint batch diff makes every retained turn look unchanged. |
| 205 | PAN-6184 | M | medium | ok |  |  | 10 minor CodeRabbit findings on merged PAN-6174 PR #6183; failed bulk pane read reports live agents exited, git errors fail agent list. |
| 205 | PAN-6234 | S | medium | ok |  |  | CodeRabbit follow-up for merged PAN-6219 (PR #6229): 5 Minor findings in the browser dashboard hand-off; fix or close each. |
| 205 | PAN-6268 | M | medium | ok |  |  | 10 Major CodeRabbit findings on merged PAN-6041 P5 annotations: notes lost on Stop/Resume or scheduled sends, Send hijacks Enter. |
| 205 | PAN-6274 | M | medium | ok |  |  | 18 Minor CodeRabbit findings on merged PAN-6239 Skills panel (PR #6273): issue-scope writes, ownership check, stale skill state. |
| 205 | PAN-6277 | S | medium | ok |  |  | 10 Minor CodeRabbit findings on merged PAN-6049 DevTools dock (PR #6275): Design Mode key capture, stale caches, Inspect expiry. |
| 205 | PAN-6355 | S | medium | ok |  |  | 4 minor CodeRabbit findings on the account-switch banner: a failed liveness or sign-in read can clear failures or drop queued moves. |
| 205 | PAN-6411 | M | medium | ok |  |  | 17 CodeRabbit findings (6 Major) on merged PAN-6390 wiki skill: secret redaction gaps across chunks and raw/ copies, scaffold overwrite. |
| 205 | PAN-6547 | M | medium | ok |  |  | 15 CodeRabbit findings (6 Major) on merged PAN-6149 Linear replies: questions lost on failed delivery, wrong model, relay settlement. |
| 205 | PAN-6559 | S | medium | ok |  |  | CodeRabbit follow-up on merged PAN-6522: 2 Major findings (cache keys, feedback store migration on project key change). |
| 206 | PAN-4365 | S | medium | ok |  |  | Stale defaults: workhorses.expensive is Opus 4.8 and the flywheel role is a literal that ignores the slot; evals now unblocked |
| 207 | PAN-5922 | M | medium | ok |  |  | Disk vital and Needs-you alert share 85%/95% thresholds and the Disk breakdown as one measurer; alert missed a 98%-full disk. |
| 208 | PAN-5897 | M | medium | ok |  |  | Resources Capacity strip: five tiles, 'unavailable' not 0, spawn gate 'N more agents'; fixes gate never showing SOFT/BLOCKED. |
| 209 | PAN-6180 | S | medium | ok |  |  | 3 CodeRabbit findings on merged PAN-6168 PR #6179; 1 Major: Home composer card can misplace slash and mention menus. |
| 210 | PAN-6376 | S | medium | ok |  |  | Bots page and Connect a bot show 'Grok through the xAI API' as a run-now option; both blockers (PAN-6367, PAN-6365) merged. |
| 213 | PAN-3508 | S | high | ok |  |  | pan reload deletes the generation the global pan link points at, so the CLI vanishes mid-deploy for anyone invoking from elsewhere. |
| 214 | PAN-3303 | S | high | ok |  |  | An empty registered-projects 200 is treated as authoritative, latching Command Deck at 'Unknown project' until a manual page reload. |
| 215 | PAN-4364 | S | medium | ok |  |  | GPT-6 catalog: gpt-6-sol misclassed frontier and OpenAI tierModels still remap to GPT-5.6; prerequisites have closed |
| 216 | PAN-3196 | S | high | ok |  |  | Root-owned container residue makes close-out die on EACCES after passing every DoD row; same family as PAN-3570. |
| 217 | PAN-3186 | XS | high | ok |  |  | One configured non-git member (auricle/infra) blanks pipeline membership for the whole project the resolver claims it can answer. |
| 218 | PAN-6377 | S | medium | ok |  |  | Live bot-task checks (scheduled runs, large file fetch, Grok Bot posts a video) on the operator's screen; PAN-6366 merged. |
| 219 | PAN-5517 | M | medium | ok |  |  | Tiered Execution settings save supervisor, call-out and replay options nothing acts on; PlanCard toggle hits a route deleted in PAN-3917. |
| 220 | PAN-3179 | M | high | ok |  |  | A UAT promote is complete at merge time with no production-reach check, so members read shipped while prod serves the old build. |
| 221 | PAN-3130 | S | high | ok |  |  | Identifier-joined write paths have no containment assertion, so a crafted issue or agent id could redirect a canonical write. |
| 222 | PAN-3047 | XS | high | ok |  |  | Strike-branch teardown uses --is-ancestor, which cannot see a squash merge, so all 96 strike/* branches survive as residue. |
| 223 | PAN-3046 | XS | high | ok |  |  | pan exits with ERR_UNHANDLED_REJECTION when the PostHog shutdown flush times out, so callers read a successful merge handoff as failure. |
| 224 | PAN-1711 | S | high | ok |  |  | Dashboard event-loop stalls under load force watchdog restarts; the root cause behind the PAN-3522 churn and the 0.5-1.5s API latencies. |
| 225 | PAN-3667 | M | high | ok |  |  | CLIProxy has no cross-family remap, so every Anthropic-pinned subagent dies at spawn in a proxied session; stopgap is hand-written. |
| 226 | PAN-5435 | M | medium | ok |  |  | React Compiler burn-down for app shell, pages, hooks, lib: 67 skips, 100 memo sites. Do first; hooks feed all groups. Unblocked. |
| 226 | PAN-5532 | S | medium | ok |  |  | Six dashboard UI bugs where text or filters disagree with code: Experimental copy, Cycle filter, No PR chip, Merging label, palette. |
| 227 | PAN-6019 | S | medium | ok |  |  | Sonner Toaster ignores dashboard theme and permission toasts cover the composer and fire for the on-screen conversation. |
| 228 | PAN-5551 | S | medium | ok |  |  | Emergency stop writes a flywheel pause nothing reads and its toast names a missing control; no CLI clears the Deacon freeze. |
| 229 | PAN-5555 | S | medium | ok |  |  | add-repo parses repo-groups.yaml by regex: block lists and hyphenated groups fail; auto-detect needs workspaces_dir. |
| 230 | PAN-4575 | S | high | ok |  |  | Kimi ACP cancel is sent with id:"" and rejected, so interrupts never stop Kimi; late chunks land after turn_completed. Unblocked. |
| 230 | PAN-5552 | S | medium | ok |  |  | pan docs disable/enable: default session scope does nothing and project scope acts global; DOCS-RAG.md names wrong keys. |
| 231 | PAN-5454 | S | medium | ok |  |  | Clients read welcome.tier and gate on capabilities; Account card and pan account status show the paid plan. PAN-4294 merged. |
| 231 | PAN-5553 | M | medium | ok |  |  | pan artifacts share is a stub, printed /s/ wrapper URL has no route, and the briefing names an invalid command. |
| 232 | PAN-5116 | S | high | ok |  |  | restart-all closes the pane but the launcher ignores SIGHUP, so the old ACP host and agent child keep running; stop runtime first. |
| 232 | PAN-5549 | XS | medium | ok |  |  | pan restore never restores the agents folder that pan sync backs up; backups list it but restore skips it. |
| 232 | PAN-6021 | S | medium | ok |  |  | Re-review follow-ups to PAN-6014 inline permission cards: wrapped commands, no-description prompts, trailing ellipsis, dismiss key. |
| 233 | PAN-3510 | S | high | ok |  |  | Agent stop leaves detached docker-run test containers alive for hours, contending with other agents' quality gates. |
| 235 | PAN-4616 | S | medium | ok |  |  | After PAN-4614 lands, check whether GitHub mergeable honors merge=union; if not, plan a merge-gate fallback |
| 236 | PAN-4747 | S | high | ok |  |  | Two pan reloads built into the same generation slot 12s apart; restart lock taken over early, first build died on TS6053. |
| 237 | PAN-3355 | XS | high | ok |  |  | sessionExists collapses 'no such session' and 'could not ask' into false, so callers read not-running when liveness is unknown. |
| 239 | PAN-4348 | S | medium | ok |  |  | Verification emits warn-first evidence of changed files outside every item's files_scope, so scope creep is visible |
| 240 | PAN-3218 | S | high | ok |  |  | No release-drift signal: an install-breaking fix sat merged and unpublished for ~9 hours with nothing surfacing it. |
| 240 | PAN-6429 | S | high | ok |  |  | release.yml publishes packages serially; npm review holds stack past the 45-min wait, so v0.96.1 needed a manual rerun. |
| 241 | PAN-3210 | XS | high | ok |  |  | Close-out teardown scopes by compose project while the guard scopes by working_dir, so an unprefixed dead init container blocks it. |
| 241 | PAN-5848 | XL | medium | ok | ✓ |  | Epic: Resources page overhaul. Layout approved (PAN-5857); linked machines: local page plus strip, no switcher. Container only. |
| 244 | PAN-3108 | XS | high | ok |  |  | dashboard.log reached 867MB with no rotation — disk cost and un-greppable incident logs exactly when they're needed. |
| 245 | PAN-3094 | XS | high | ok |  |  | pan done's merge fallback still force-pushes a fast-forwardable branch, so a rejected push leaves completion half-done. |
| 246 | PAN-3012 | M | high | ok |  |  | Archiving preserves the pointer, not the data: harnesses delete session JSONL on their own schedule and the conversation is unrecoverable. |
| 247 | PAN-3627 | XS | high | ok |  |  | backlog-auto-trigger throws on a legitimately empty manifest, so a plain npx @overdeck/core in a non-project dir prints a stack trace. |
| 249 | PAN-4346 | S | medium | ok |  |  | Byte ratchet on the always-loaded rules bundle (40 KB, no ceiling); seeded at current size, growth forbidden |
| 251 | PAN-3235 | S | high | ok |  |  | Render and answer agent pane-choice menus on the decision card; PAN-3228 shipped the core and CLI, the dashboard UX remains. |
| 252 | PAN-4203 | L | high | ok |  |  | Operator-requested pan replan + right-click Replan: API-archive stale branch, verify, reset, comment, auto-replan from main. |
| 253 | PAN-3789 | L | medium | needs-refinement |  |  | MCP servers configured in standalone Codex never reach Overdeck conversations; no setup, auth or lifecycle story across harnesses |
| 254 | PAN-3175 | M | high | ok |  |  | Merge-train ordering derives conflicts from file overlap alone, so semantically dependent members batch in any order and break the schema. |
| 255 | PAN-6075 | M | medium | ok |  |  | Single-repo GitLab MRs auto-merge only with a server-recorded approval at the reviewed head; split from PAN-6070. |
| 258 | PAN-3332 | S | high | ok |  |  | A detached slash-command spawn died in 150ms while the UI kept saying 'running in the background'; the activity must own its outcome. |
| 259 | PAN-4426 | M | medium | ok |  |  | Dashboard controls for Deft Directive detection and managed mode over the PAN-3943 library; blocker has closed |
| 260 | PAN-4345 | XS | medium | ok |  |  | Terse gate-integrity rule (fix the work, never the gate) plus a Rule Authority note in rule authoring |
| 261 | PAN-3013 | XS | high | ok |  |  | Role-spawn wrote 26 session-scoped hook paths into the durable ~/.claude/settings.json; they fail on every Linear tool call forever. |
| 262 | PAN-3771 | M | high | ok |  |  | Conversation search silently empty end-to-end: palette flag off by default, FTS scan manual-only, no summaries. |
| 263 | PAN-4530 | XS | medium | ok |  |  | Flywheel skill: define 'pipeline clear', go idle with conversation open, and never stop on a stuck pipeline |
| 264 | PAN-3533 | L | high | ok |  |  | No per-project resource partitioning, so one project's docker stacks and installs starve another project's pipeline and the dashboard. |
| 265 | PAN-3107 | S | high | ok |  |  | OOM spikes are unattributable after the fact; productize the machine-local memory-attribution census stopgap. |
| 266 | PAN-4512 | M | medium | needs-refinement |  |  | Tier escalation config is shown but nothing fires it since the Cut; choose a trigger, persist tierOverrides, re-dispatch |
| 269 | PAN-4510 | S | medium | ok |  |  | Show effort on issue-view agent rows, conversation rows and Agents-page conversation entries; split from closed PAN-4259 |
| 270 | PAN-2190 | L | high | ok |  |  | Decompose routes/workspaces/merge-ops.ts (1,925 lines) |
| 271 | PAN-2233 | L | high | ok |  |  | decompose merge-agent.ts (1,414 lines) into focused modules |
| 272 | PAN-2186 | S | high | ok |  |  | Rescoped: after a merge the pending auto-merge row must clear and tracker labels must match the merged PR. Label-retry half is PAN-3557. |
| 273 | PAN-4632 | S | medium | ok |  |  | Markdown chip 'Open in File Manager' xdg-opens the file in its MIME app and sticks as the left-click default; drop it, repair stored pref. |
| 275 | PAN-2242 | S | high | ok |  |  | Unidentified duplicate caller fires complete-planning in pairs every ~2 minutes (perpetual loop while session survives) |
| 276 | PAN-2240 | S | high | ok |  |  | pan tell contradicts itself on dead ohmypi sessions |
| 277 | PAN-4926 | XS | medium | ok |  |  | pan down SIGTERMs the smee pidfile PID without verifying it is smee; a reused PID kills an unrelated process. XS guard + test. |
| 278 | PAN-2243 | S | high | ok |  |  | pan plan finalize: CLI aborts complete-planning at 90s while the server handler legitimately finishes later (false ✖ Failed) |
| 279 | PAN-2202 | S | high | ok |  |  | complete-planning silently skips spec promotion on a dead session's unanswered AskUserQuestion |
| 280 | PAN-2237 | S | high | ok |  |  | pan plan done swallows vbrief quality lint details |
| 282 | PAN-4811 | M | medium | ok |  |  | Lanes on a new Fly VM plus gauntlet.fly.max_vms cap; PAN-4743 landed the Fly target door, so this is now unblocked. |
| 283 | PAN-5079 | S | high | ok |  |  | pan task claim/cancel/done write any id, so a typo leaves a stray row in the committed continue file an agent can't remove. |
| 284 | PAN-5446 | S | medium | ok |  |  | 7 CodeRabbit findings on merged PAN-4590 sast gate; 2 Major: dirty scans not bound to tree, incomplete scans reported as scanned |
| 284 | PAN-6139 | XL | medium | ok | ✓ |  | Slack and Linear umbrella under PAN-6505. Shared intakes are done; Slack is now split across PAN-6141 and PAN-6601 to PAN-6604. |
| 285 | PAN-4778 | S | medium | ok |  |  | Workspace-image CI never published: wrong Fly app, fly not on PATH, no FLY_API_TOKEN (operator). Fly VMs run a June image. |
| 285 | PAN-6569 | M | medium | ok |  |  | Delegated Linear starts read the issue with the personal Linear key, so a second Linear workspace on one machine cannot start work. |
| 286 | PAN-6570 | XS | medium | ok |  |  | Linear start-failure text says "delegate again", which opens no new session; point users at an @Overdeck mention instead. |
| 287 | PAN-2211 | M | high | ok |  |  | writeSwarmSlotCompletion has no production caller; pan done in a slot workspace must record it. Swarm is dormant (Cut D11). |
| 287 | PAN-570 | XS | medium | needs-refinement |  | PAN-2642 | PLAN badge on plan-covered costs; PAN-6056 (#6107) shipped a PLAN badge in the Usage page, so verify and likely close. |
| 288 | PAN-2210 | M | high | ok |  |  | Rewritten pan done has no slot handling: a slot agent takes the issue-level PR/review path. Must record slot completion only. |
| 288 | PAN-6574 | XS | medium | ok |  |  | Linear integration member list returns app users (Linear bot, Overdeck app); filter app and deactivated users from the picker. |
| 289 | PAN-6619 | S | medium | ok |  |  | Open Linear app installs beyond its owner workspace; verify a second workspace on a suitable machine and independent revocation. |
| 290 | PAN-6150 | S | medium | ok |  |  | Linear agent: register the Linear app, set Worker secrets, live end-to-end check. Last of campaign lane B Linear chain. |
| 291 | PAN-6507 | M | medium | ok |  |  | GitHub Issues delegation; PAN-6146 intake is done. PRD committed; held while the order book drains for the npm checkpoint. |
| 292 | PAN-2754 | S | high | ok |  |  | `always` is inert |
| 292 | PAN-6141 | M | medium | ok |  |  | Slack bot: @mention or DM Overdeck to start work; approvals by DM. Its PAN-6146 shared intake is done. |
| 293 | PAN-2809 | M | high | ok |  |  | Live-terminal Playwright UAT blocked in containerized workspaces (node-pty musl/glibc mismatch + Vite/Traefik WS Origin 403) |
| 293 | PAN-6508 | M | medium | ok |  |  | Jira delegation with status/comment replies. PRD committed; held while order book drains for npm checkpoint. |
| 294 | PAN-6601 | L | medium | ok |  | PAN-6141 | Slack machine handler: a mention starts an issue or conversation; the PR and answer return to the thread. |
| 295 | PAN-6603 | M | medium | ok |  | PAN-6141, PAN-6601 | Slack install, allowlist, channel defaults in Settings and pan integrations, plus docs. No Slack install is possible without it. |
| 296 | PAN-6602 | M | medium | ok |  | PAN-6601 | Slack questions and permission prompts by DM with buttons. New answer path that approves tool use, so needs deep inspection. |
| 297 | PAN-6604 | S | medium | ok |  | PAN-6141, PAN-6601, PAN-6602, PAN-6603 | Register the Slack app, set Worker secrets, run the live check. Needs operator sign-in and Worker deploy. |
| 299 | PAN-1766 | S | high | ok |  |  | work agents hang on Claude Code settings-file protection when editing .claude/** |
| 300 | PAN-4853 | M | low | ok |  |  | SageOx dashboard views (session tab, context trace, project panel); blocked by PAN-4852; session-to-issue mapping is a checkpoint |
| 300 | PAN-6553 | M | medium | ok |  |  | 8 unsettled CodeRabbit findings on merged budgets PR #6552 (resume/handoff ordering, budget validation). Fix or close each. |
| 300 | PAN-6573 | S | medium | ok |  |  | Running dashboard ignores a CLI pan account login until restart, so the machine stays out of the overdeck.ai directory. |
| 301 | PAN-2266 | M | high | ok |  |  | feat: add zcode harness and make it the default for glm-5.2 |
| 302 | PAN-1578 | M | high | ok |  |  | GitHub Copilot CLI as a first-class harness (pipeline peer to Claude Code, Pi, Codex) |
| 302 | PAN-6576 | M | medium | ok |  |  | Delivery-metrics follow-ups from PR #6560: capture coverage, verdict durability offline, partial 7-day totals, docs. Unblocked. |
| 305 | PAN-466 | M | high | ok |  |  | Add QwenCoder CLI as a supported runtime alongside Claude Code and Codex |
| 310 | PAN-6138 | L | low | ok |  |  | Browser P8c: bind certificate trust to the cert Chromium received; needs a design, CDP hides the cert before commit. |
| 311 | PAN-1311 | M | high | needs-refinement |  |  | Swarm: fast-track tier |
| 313 | PAN-4863 | S | medium | ok |  |  | Manual AC-10 check of Anywhere connect on a real systemd VPS; needs a release shipping `pan connect` and a human-provisioned VPS. |
| 314 | PAN-1246 | M | high | ok |  |  | Perf: projection-cached VCS driver for diff/checkpoint reads (port of t3code #2586) |
| 315 | PAN-1253 | M | high | needs-refinement |  |  | Flywheel: respect issue dependencies before autopicking work |
| 316 | PAN-1357 | M | high | ok |  |  | Template conversations: load curated skill bundles into a single conversation |
| 316 | PAN-6121 | S | medium | needs-refinement |  |  | Duplicate of PAN-6119 (same two PAN-6058 security-review findings, filed twice); close one before work starts. |
| 317 | PAN-1915 | M | high | ok |  |  | enhancement(security): API key at-rest hardening |
| 318 | PAN-3333 | M | medium | ok |  |  | Model pickers show $/1M, useless under a subscription; show relative plan drain, reading S3's plan-capacity table. |
| 318 | PAN-4886 | S | medium | ok |  |  | Live relay check on Fly unrun three times: device codes expire unapproved. Needs an operator present to approve one code. |
| 319 | PAN-1435 | XS | high | ok |  |  | API keys in ~/.panopticon/config.yaml stored as plaintext |
| 319 | PAN-6605 | L | medium | ok |  |  | Rally ids (US100) fail workspace, branch and spec lookups, so no Rally issue can finish the pipeline. Up to 46 files. |
| 320 | PAN-6071 | M | medium | ok |  |  | Browser P8b: render profile chip menu, cert interstitial and permission prompt in the stream pane; P2, P3 and P8 have landed. |
| 320 | PAN-6509 | M | low | ok |  |  | Rally delegation; niche tracker. PRD committed; held while order book drains for npm checkpoint. |
| 322 | PAN-4297 | L | medium | ok |  |  | Hosted encrypted vault on overdeck.ai in tester mode; account service built 2026-10-02, billing no longer a prerequisite |
| 323 | PAN-2350 | L | high | needs-refinement | ✓ |  | Epic rebaselined 2026-09-28; account service and share-service slice 1 built 2026-10-02. Children carry the order. |
| 324 | PAN-1217 | XS | high | ok |  |  | Requirements reviewer: classify each AC as in_pr_scope vs whole_feature_scope, only !-block in-PR-scope items |
| 325 | PAN-2079 | M | high | needs-refinement |  |  | Inbox spine: boot reconciliation (producer #1) is gone; may still be worth pursuing for pending AUQ, cost alerts and other producers |
| 326 | PAN-4204 | S | medium | ok |  | PAN-4203 | Sync-main conflict error dumps every file path; show the count, a Replan button, and Open workspace only for few conflicts. |
| 327 | PAN-1219 | M | high | needs-refinement |  |  | Promote across-cycle review state to first-class data (cycle SHA, prior findings) instead of prompt-derived |
| 328 | PAN-1451 | M | high | needs-refinement |  |  | PAN-1124 follow-up: complete planning-on-main pivot (dropped ACs from scope drift) |
| 329 | PAN-1452 | M | high | ok |  |  | PAN-1381 follow-up: per-reviewer restart with model override (architectural mismatch with PAN-1048) |
| 330 | PAN-1553 | M | high | ok |  |  | Investigate Claude Code Fast mode support (and fast-tier pricing) |
| 334 | PAN-1479 | M | high | ok |  |  | RTK: Add telemetry to measure token savings from bash output compression |
| 336 | PAN-2720 | M | high | ok |  |  | File-size ratchet counts lines, so it rewards line-packing on the god files it means to improve |
| 336 | PAN-6280 | XS | low | ok |  |  | Verify a physical USB FIDO key completes passkey flows in server Chromium; needs real hardware, so operator-run. P10 merged. |
| 336 | PAN-6310 | M | medium | ok |  |  | Native desktop tabs: Electron cancels confirm/alert/prompt; bridge them to the person or agent. P14 (PAN-6050) merged. |
| 338 | PAN-2358 | M | high | ok |  |  | PAN-2145 follow-up: restore PAN-1535 hardening in transformMessageForHarness (rewritten during conversations.ts decomposition) |
| 340 | PAN-2193 | S | high | ok |  |  | Held issues (objection/parked/vetoed/needs-handoff) are invisible in the Command Deck tree |
| 341 | PAN-1984 | XS | high | ok |  |  | Migrate or delete the 18 dead panopticon.db modules referenced by ~30 test files (#1983 follow-up) |
| 342 | PAN-1913 | XS | high | ok |  |  | Project description: show on click, edit in dashboard, mirror into the project layer (and document what's in .pan and ~/.panopticon) |
| 342 | PAN-6227 | M | medium | needs-refinement |  |  | Tracking log for bot-connection snags; its own fixes moved to PAN-6236 and PAN-6230, so nothing is left to implement here. |
| 345 | PAN-955 | S | high | ok |  |  | Workspace devcontainer template versioning + re-render on demand |
| 346 | PAN-807 | L | high | ok |  |  | Epic C: Workspace state sanity on spawn |
| 348 | PAN-471 | M | high | ok |  |  | Cost reconciler: auto-trigger on agent lifecycle events with debounce |
| 352 | PAN-6523 | L | medium | ok |  | PAN-6507, PAN-6508, PAN-6509, PAN-6150, PAN-6141, PAN-6604, PAN-6605 | Cross-provider pilot scorecard; final campaign check after the GitHub, Jira, Rally, Linear and Slack intakes. |
| 358 | PAN-2717 | S | medium | ok |  |  | conversation permission waits missing from Awareness; strengthen alert pulse |
| 362 | PAN-4306 | M | medium | ok |  |  | Move phase/role/cleanup telemetry from activity.entry to activity.detailed so it stops evicting news; blocked by PAN-4300 |
| 363 | PAN-3701 | L | high | ok |  |  | Four separate first-party LLM client stacks; consolidate onto effect/unstable/ai LanguageModel + ExecutionPlan. PRD written. |
| 365 | PAN-4552 | M | medium | ok |  |  | Fresh-host setup errors still say 'edit config'/'run X'; audit each to auto-fix or one click, and find other first-launch dialogs |
| 369 | PAN-2649 | S | medium | ok |  |  | Ctrl+K conversation search indexes Claude transcripts only |
| 371 | PAN-2572 | M | medium | ok |  |  | Noisy EBADENGINE + deprecation warnings on npx/npm install make a healthy install look broken |
| 372 | PAN-2563 | S | medium | ok |  |  | npm-flavor desktop (npx @overdeck/desktop) lacks node_modules for the server's externalized deps |
| 372 | PAN-5866 | M | medium | ok |  |  | Record the sender of each delivered message so conversation search ranks operator words above agent reports. |
| 372 | PAN-5867 | S | medium | ok |  |  | Palette: return conversationsTotal and show a 'Show N more conversations' row when more than 15 match. |
| 372 | PAN-6597 | S | medium | ok |  |  | Every /okf command and pan knowledge fail when the first python3 lacks PyYAML; pan install must supply it and pan doctor report it. |
| 373 | PAN-2554 | S | medium | ok |  |  | clicking a project doesn't update the browser URL |
| 377 | PAN-4303 | S | medium | needs-refinement |  |  | Steer busy Codex app-server turns via turn/steer; verify first whether turn/start already steers. Needs PAN-4292's steerKind. |
| 379 | PAN-2501 | S | medium | ok |  |  | deleteResourceVenvEffect's HttpRouter.schemaParams call fails typecheck under the root tsconfig (masked by src/dashboard/** exclusion) |
| 380 | PAN-2492 | S | medium | needs-refinement |  |  | pane-detected waits (rate-limit/session-resume) surface as 'needs you' but cannot be answered from the dashboard |
| 381 | PAN-5865 | M | medium | ok |  |  | Add a calibrated traced-cost assertion beside Linux pid-net so budget 50 still catches slow leaks; confirm Herdr churn first. |
| 381 | PAN-6030 | S | medium | ok |  |  | Costs page shows a 'null' issue row with $14,821; fold string-null cost rows into unattributed and fix the writer. Clear ACs. |
| 384 | PAN-2454 | S | medium | ok |  |  | ratchet audit fails per-commit on push ranges whose NET baseline delta is zero |
| 385 | PAN-2428 | XS | medium | ok |  |  | MYN workspace Traefik routing broken post-rebrand |
| 387 | PAN-2416 | S | medium | ok |  |  | codex agents can wedge on the Codex CLI first-run/consent screen |
| 388 | PAN-4250 | XS | medium | ok |  |  | Stale dated CONVERSATION_TITLE_MODEL literal throws UnknownModelError when titleModel config is unset; one-line fix plus audit |
| 391 | PAN-2287 | S | medium | ok |  |  | every supervisor.log line written twice |
| 392 | PAN-5372 | XS | medium | ok |  |  | First split in a Stage deck remounts the open pane, silently dropping an unsaved editor draft; fix with a stable key per paneId. |
| 393 | PAN-3661 | XS | medium | ok |  |  | Secure review-mode dispatch dropped the HTTP-200 semantic-rejection surface; two frontend tests fail locally while CI stays green. |
| 394 | PAN-3288 | XS | medium | ok |  |  | Dev-checkout preflight: after a git pull that adds a dep, the CLI dies with ERR_MODULE_NOT_FOUND instead of saying 'run bun install'. |
| 395 | PAN-3164 | XS | medium | ok |  |  | probeUatStack reports readiness from container count, so the UI offers 'Open UAT frontend' while the API is still resolving Maven deps. |
| 398 | PAN-5436 | L | medium | ok |  |  | React Compiler burn-down for components/chat: 44 skips in 30 files, then drop 163 manual memo sites. PAN-4561 has merged. |
| 399 | PAN-5438 | L | medium | ok |  |  | React Compiler burn-down for Command Deck, Stage, frame, dock: 56 skips, 237 memo sites. PAN-4561 has merged. |
| 400 | PAN-5366 | M | medium | ok |  |  | Conversation page cannot show whether per-turn memory injection reaches it; add a state route and a status-line part. |
| 401 | PAN-3944 | S | medium | needs-refinement |  |  | Main fix landed (host-backed targets skip Herdr agent.prompt); remaining: buffer bracketed paste in the app-server host, placeholder guard |
| 401 | PAN-5792 | XS | high | ok |  |  | Fix on main (bc733bb0b83, 31552d1bdc1); left open until a held-for-UAT GitLab MR is seen staying ready past the gate TTL. |
| 402 | PAN-3829 | L | medium | ok |  |  | Managed Claude launch home: overlay hooks/settings/plugins/auth without touching native ~/.claude (draft at handoff/20260909/main) |
| 403 | PAN-2280 | M | medium | ok |  |  | Resumed conversations wedge without writing transcripts when dashboard is black-holed |
| 404 | PAN-2197 | S | medium | ok |  |  | work agents skip `pan done` (manual push instead) |
| 405 | PAN-2069 | XS | medium | ok |  |  | caveman: follow-up gaps |
| 406 | PAN-5921 | M | medium | ok |  |  | Resources Disk: Remove workspace of a closed issue via the action door, refusing dirty, unpushed, nested or polyrepo worktrees. |
| 406 | PAN-5976 | S | medium | ok |  |  | Home composer shrinks to ~120 px beside the project chip and the mode button clips to "Simpl" at 390 px phone width. |
| 408 | PAN-4208 | M | medium | ok |  |  | #4205 follow-ups: Effect-free config read for telemetry to hit <100ms pan --version; CI import test for lazy command targets |
| 409 | PAN-1846 | S | medium | needs-refinement |  |  | unbounded log growth |
| 410 | PAN-1830 | S | medium | ok |  |  | Reviewer stuck on gpt-5.5 rate-limit modal blocks REVIEWER_READY |
| 411 | PAN-1816 | S | medium | ok |  |  | Scratch/UAT-lifecycle issues (PAN-18031) enter the real pipeline: kanban, review convoys, agent registry |
| 412 | PAN-1795 | S | medium | ok |  |  | Codebase map bootstrapped in planning worktree is never promoted to main |
| 416 | PAN-1755 | S | medium | ok |  |  | uat stuck-assembly cap (30m) kills slow-but-alive assemblies and leaves orphaned conflict agents racing the next generation |
| 417 | PAN-3516 | XS | medium | ok |  |  | Repo .claude/skills holds stale duplicates of pan-handoff, pan-flywheel and okf, so overdeck-dev sessions load outdated skill text. |
| 421 | PAN-3016 | M | medium | ok |  |  | Operator ask: every view should be URL-addressable; cockpit tabs, stage panes and several drawers are still local state. |
| 421 | PAN-5862 | M | medium | ok |  |  | Stamp started_by on the remaining conversation creation doors and make startOrigin required. PAN-5849 merged; unblocked. |
| 421 | PAN-5919 | XS | medium | ok |  |  | Backlog page order-book membership reads a promotedIssues Set that only grows; derive it from /api/orders data. |
| 422 | PAN-3890 | S | medium | ok |  |  | opencode provider stream errors (rate limit) are invisible in the feed and never retried; first message dies silently |
| 424 | PAN-5028 | M | medium | ok |  |  | list_pending_input loses a conversation's AskUserQuestion after the PAN-1520 deny hook, contrary to the existing test's contract. |
| 425 | PAN-5386 | XS | medium | ok |  |  | CodeRabbit follow-up for PAN-5361 (PR #5373): 1 Major finding, baseline burst can hide an idle regression in bare-host smoke |
| 426 | PAN-1673 | S | medium | ok |  |  | Regression: pi + gpt-5.5 fails with 'No API key for provider: openai-codex' (worked previously) |
| 427 | PAN-5227 | S | medium | ok |  |  | Closed-issue reaper re-checks every issue's state every 60 s, spending ~25% of the GitHub App REST bucket while idle. |
| 428 | PAN-5439 | L | medium | ok |  |  | React Compiler burn-down for explorer, God View, conversations, workspace, project: 40 skips, 132 memo sites. |
| 429 | PAN-1669 | S | medium | ok |  |  | restart-with-model doesn't emit a live event |
| 431 | PAN-1627 | M | medium | ok |  |  | Substrate: Claude Code's native .claude/** settings-edit protection wedges in-scope work agents (un-overridable by PreToolUse auto-appr… |
| 432 | PAN-1624 | S | medium | ok |  |  | pan handoff --author external: authored doc is socket_write-ten but never submitted |
| 433 | PAN-3901 | S | medium | ok |  |  | test-skip gate has no audited exemption for opt-in live suites (skipIf on env/binary); allowlist row with justification |
| 435 | PAN-5437 | M | medium | ok |  |  | React Compiler burn-down for components/Settings: 60 skips in 31 files, 27 memo sites. PAN-4561 has merged. |
| 436 | PAN-3862 | L | medium | needs-refinement |  |  | /agents-v2 machine session explorer over Herdr + all tmux servers; local first, remote via the PAN-3762 environment model |
| 437 | PAN-1572 | M | medium | needs-refinement |  |  | Settings permission-mode can desync from the resolved mode; body cites the removed DSP flag and a renamed symbol — rewrite first |
| 438 | PAN-4627 | S | medium | ok |  |  | Homebrew Claude Code installs get a copy-only upgrade banner; make the brew plan runnable and auto-upgrade outdated runnable installs. |
| 439 | PAN-1571 | S | medium | ok |  |  | Large multi-line pastes (handoff docs) land unsubmitted |
| 440 | PAN-1565 | S | medium | ok |  |  | Defensive mitigation: auto-recover conversations poisoned by Claude Code thinking-block resume 400 (upstream #63147) |
| 441 | PAN-5312 | S | medium | ok |  |  | Quality-gate admission: a head that can never fit alone serializes every gate behind it. |
| 441 | PAN-5982 | S | medium | ok |  |  | Fly remote start dies on a transient exec 408 during machine setup: no step label, no retry, no progress in the spawn log. |
| 442 | PAN-5241 | L | medium | ok |  |  | Spill work agents to linked machines, then Fly, when this machine is full, up to operator caps. |
| 445 | PAN-1449 | S | medium | ok |  |  | Memory extraction still failing; the live symptom PAN-4370 closed and PAN-4374 adds a working provider; layout half remains |
| 447 | PAN-5180 | M | medium | ok |  |  | Tab-open REST burst (~45 requests) delays every client 1.0-1.4 s; uncached prerequisite and status probes. |
| 447 | PAN-5562 | M | medium | ok |  |  | pan cost today/week/month/report read dead per-day files and print $0; budgets never accrue; Costs page Event Count wrong. |
| 447 | PAN-5576 | S | medium | ok |  |  | Moonshine, the default dictation provider, has no sidecar on npm installs; pan install builds only in a source checkout. |
| 448 | PAN-5264 | M | medium | ok |  |  | Attribute the app-rest GitHub caller (1,422 untraced App REST calls/hour), then cut the largest path. |
| 450 | PAN-5440 | L | medium | ok |  |  | React Compiler burn-down for all remaining components: 78 skips in 42 files, 288 memo sites. Largest group; do last. |
| 451 | PAN-5557 | S | medium | ok |  |  | pan up on Linux treats the overdeck CLI in ~/.local/bin as the desktop app, prints a false launch and skips its own startup path. |
| 452 | PAN-3616 | S | medium | ok |  |  | Planned deploy restarts show the alarm-toned Reconnecting banner; use the lifecycle signal for calm 'updating' copy. |
| 452 | PAN-5556 | M | medium | ok |  |  | Desktop app tray status, six notification switches, Open Workspace menu and Linux launch-at-login are dead controls; fix or hide. |
| 454 | PAN-5322 | S | medium | ok |  |  | CodeRabbit follow-up on PR #5319: unguarded identifier.toUpperCase(), modal focus, needs-you rows that open nothing. |
| 455 | PAN-5317 | S | medium | ok |  |  | CodeRabbit follow-up on PR #5127: route live Codex app-server sends correctly; no replayable mail for keyed sends. |
| 455 | PAN-5565 | XS | medium | ok |  |  | CodeRabbit follow-up on merged PAN-5541: close only the answered request; keep seeded queries fresh in a test. |
| 455 | PAN-5988 | XS | medium | ok |  |  | 4 Minor CodeRabbit findings on merged PAN-5974 PR #5984: 2 watchdog.ts (overlap PAN-5987 item 2), 2 docs wording. |
| 455 | PAN-6166 | XS | medium | ok |  |  | 2 Minor CodeRabbit findings on merged PAN-6144 PR #6163: plan-run name mismatch, journal read failure hiding turn-end item. |
| 455 | PAN-6216 | XS | medium | ok |  |  | 2 Minor CodeRabbit findings on merged PAN-6212 reconciler fix: eventsImported undercount, oversized unterminated last line unreported. |
| 455 | PAN-6323 | S | medium | ok |  |  | 7 Minor CodeRabbit findings on merged PAN-6315 PR #6322: trace coverage may read a different PRD, AC-failure text omits trailers. |
| 456 | PAN-5560 | S | medium | ok |  |  | pan docs reindex ignores docs.* config and, from an npm install, silently overwrites a full index with a partial corpus. |
| 456 | PAN-5903 | M | medium | ok |  |  | Resources: close one agentless pane or all idle ones via the action door; bulk close skips unknown-children panes. |
| 457 | PAN-2976 | L | medium | ok |  |  | Generalize the ACP harness to any capability-passing ACP CLI: named adapters plus a config-declared custom-agent escape hatch. |
| 458 | PAN-1444 | S | medium | ok |  |  | Follow-up to PAN-1416: dashboard port lockfile + pan doctor multi-instance check |
| 458 | PAN-5981 | S | medium | ok |  |  | Resources page prices every Fly Machine 'not measured': priceFlyMachine is still a stub after PAN-5841 added the price table. |
| 459 | PAN-2469 | S | medium | ok |  |  | Assembly landed (mergeReadySlots + finalization); remaining: alarm when all slots merged but no review requested. Swarm dormant. |
| 459 | PAN-5905 | S | medium | ok |  |  | Resources paid band: Stop and Destroy a Fly Machine through the existing Fly door; merge-run refusal applies. |
| 460 | PAN-1433 | S | medium | ok |  |  | Conversation agents can leave host main repo in abandoned git rebase state for hours |
| 460 | PAN-5906 | L | medium | ok |  | PAN-5903, PAN-5905 | Resources: per-issue Release everything, merge-guarded stack actions, bulk select; also deletes duplicate Stacks and dead row list. |
| 461 | PAN-1416 | S | medium | ok |  |  | Workspace-spawned dashboards must never claim the canonical dashboard port |
| 461 | PAN-5582 | S | medium | ok |  |  | 11 CodeRabbit doc findings on merged PAN-5500 PR #5581; 1 Major: push-notifications must enable token sign-in before manual Serve. |
| 461 | PAN-5904 | M | medium | ok |  |  | Resources System section plus operator-confirmed Kill / Kill tree for unowned host processes, pid bound to start time. |
| 461 | PAN-5946 | M | medium | ok |  |  | CodeRabbit follow-up on merged PAN-5847 (PR #5944): 18 minor findings, incl. compaction dropping appends and stale refresh races. |
| 463 | PAN-4151 | L | medium | needs-refinement |  |  | Deferred remainder of PAN-3822/#4067: GitLab MR sync, PR page + search, handoff link copy, diffstat, link-dialog a11y, sync throttle |
| 464 | PAN-1330 | S | medium | ok |  |  | CLI cannot address planning-*/specialist-* sessions |
| 467 | PAN-1173 | S | medium | ok |  |  | pan show <bare-number> derives wrong agent ID for PAN-prefixed issues |
| 469 | PAN-3354 | XS | medium | ok |  |  | The archive write door accepts kind=main, hiding a project's singleton workspace with no unarchive affordance in the UI. |
| 470 | PAN-3178 | XL | medium | ok |  |  | Make worktrees and diffs first class: +/- badge, dedicated Changes surface, conversation worktrees. PRD and mockup exist. |
| 470 | PAN-5571 | XS | medium | ok |  |  | Archived (N) expander never renders: list fetch omits includeArchived, so archived workspaces vanish with no UI way back. |
| 471 | PAN-3017 | S | medium | ok |  |  | The issue-page UAT panel renders only inline actions, so restart/rebuild/stop are unreachable outside the rail's context menu. |
| 472 | PAN-5174 | XS | medium | ok |  |  | Flaky CI test: share/rate-limit.test.ts flips 201/429 under CI timing; quarantine or make deterministic. |
| 473 | PAN-3873 | M | medium | ok |  |  | GitHub event delivery: support gh webhook forward alongside smee with guided setup, settings exposure, and docs |
| 474 | PAN-5346 | S | medium | ok |  |  | Auth docs misstate #overdeck_token delivery, the Origin rule and 401 troubleshooting; PAN-5344 fix has landed. |
| 475 | PAN-1150 | S | medium | ok |  |  | Settings: "Anthropic is not configured" warning persists in Model Routing after claude /login (Provider tab disagrees) |
| 476 | PAN-1149 | S | medium | ok |  |  | v0.9.3 upgraders: stale workhorses.mid: claude-sonnet-4-7 in config.yaml keeps breaking Model Routing saves |
| 478 | PAN-1129 | S | medium | ok |  |  | Review-request route pushes wrong branch name: 'feature/977' instead of 'feature/pan-977' |
| 479 | PAN-1128 | S | medium | ok |  |  | Channels: spurious 'no MCP server configured with that name' banner at conversation startup |
| 480 | PAN-1113 | S | medium | ok |  |  | Conversations sidebar lets you message review-specialist sessions, which derails them silently |
| 481 | PAN-1068 | S | medium | ok |  |  | PAN-1048 deferred findings: security, correctness, and model validation gaps |
| 482 | PAN-3938 | M | medium | needs-refinement |  |  | Run Muse Spark under Claude Code via cliproxy — only the paid Zen model is routable; free tier is OpenCode-client gated; needs credit… |
| 484 | PAN-932 | S | medium | ok |  |  | pan done: polyrepo uncommitted changes check + existing MR handling |
| 485 | PAN-5497 | S | medium | ok |  |  | Follow-up: accept pack groups in pan skills add, add_skills and the Add skills dialog; PAN-5464 and PAN-5465 merged. |
| 485 | PAN-927 | M | medium | ok |  |  | Rewrite containerize route: dead code, orphan processes, no pending-op tracking |
| 487 | PAN-5894 | M | medium | ok |  |  | Show Fly compute cost on the Costs page and per-issue cost views; mockup first; PAN-5841 (compute cost API) closed. |
| 488 | PAN-5895 | S | medium | ok |  |  | Find Fly machines Overdeck never started and report them as unattributed compute cost; PAN-5841 closed. |
| 490 | PAN-3732 | S | medium | ok |  |  | Codex handoff serializes a large rollout twice (~286MB peak RSS on 50MB); serialize once or stream. |
| 491 | PAN-3700 | M | medium | ok |  |  | pan acp serve would let Zed and other ACP clients drive Overdeck conversations through canonical doors. PRD written. |
| 491 | PAN-5907 | M | medium | ok |  | PAN-5903, PAN-5904, PAN-5905, PAN-5906, PAN-5897 | Resources Needs-attention section; each entry opens its action's confirmation. Last of the action children. |
| 492 | PAN-3132 | M | medium | ok |  |  | xBRIEF v0.9 agentic dispatch fields are half-adopted as a behavior accident; make difficulty/filesScope/verifyCommands a contract. |
| 492 | PAN-3290 | XS | medium | ok |  |  | xBRIEF items can carry empty metadata.traces, so docs items sit unanchored in the requirement traceability graph. |
| 494 | PAN-3909 | M | medium | needs-refinement |  |  | One agents read door (operator-directed); the cut deleted the agents table and made liveness.ts canonical — re-scope what remains |
| 495 | PAN-2659 | S | medium | ok |  |  | acquireRecordLock survives for the planning auto-start consent lock; an ownerless lock after a crash is never reclaimed. |
| 496 | PAN-3831 | S | medium | ok |  |  | Model picker: gray out models whose provider has no API key or subscription login (per-provider readiness resolver) |
| 498 | PAN-538 | S | medium | ok |  |  | pan reload freshness guard must also verify the frontend bundle |
| 499 | PAN-1164 | M | medium | ok |  |  | Conversation diff summaries update live over WebSocket (drop 5s polling) |
| 500 | PAN-3563 | S | medium | needs-refinement |  |  | pan unstick is gone; verify whether a spawned-but-never-briefed role agent can still read as running forever under liveness.ts |
| 501 | PAN-1041 | M | medium | ok |  |  | Audit and consolidate REMOTE/LOCAL gates in work-agent prompt template |
| 502 | PAN-924 | L | medium | needs-refinement |  |  | Spike: evaluate GitNexus for Panopticon integration |
| 504 | PAN-4568 | XS | medium | ok |  |  | Codex sub-agent turn start shows thread: not sub: label; adoption lands one frame late. PAN-4563 replay test has landed. |
| 506 | PAN-3530 | S | medium | ok |  |  | Four God View components poll on 30s timers instead of the documented /ws/rpc event contract. |
| 507 | PAN-3131 | L | medium | ok |  |  | Support xBRIEF planRef sharding so a 1.1MB/227-item plan stops making every finalize failure whole-plan-fatal. |
| 509 | PAN-3057 | S | medium | needs-refinement |  |  | Compaction tracking is gone; remaining bug = GPT-5.6 context window declared twice (372K vs 150K); verify separately |
| 510 | PAN-3892 | M | medium | needs-refinement |  |  | Substrate review follow-ups deferred from PAN-3845 (minor findings, config clear-sentinel); split into workable items |
| 512 | PAN-863 | M | medium | ok |  |  | One-shot sweep of stale feature branches and worktrees predating the reaper |
| 513 | PAN-817 | M | medium | ok |  |  | Improve planning dialog layout and content fit |
| 517 | PAN-646 | XS | medium | needs-refinement |  |  | Cancel no longer clears beads or a record; a Recover workflow now means reopening the tracker issue and re-planning |
| 518 | PAN-532 | M | medium | ok |  |  | Per-project and per-issue model overrides for pipeline roles |
| 521 | PAN-2626 | M | medium | ok |  |  | allow composer model switching within the same model family (e.g. Sonnet → Fable) |
| 522 | PAN-5231 | S | medium | ok |  |  | Explorer: retrying Send through pipeline after a partial failure creates a second issue and branch. |
| 522 | PAN-5575 | S | medium | ok |  |  | TTS Voice Map and Utterance Templates offer 10 event keys nothing emits; mapped voices and templates never apply. |
| 523 | PAN-5574 | S | medium | ok |  |  | Settings TTS Rate is sent to the Qwen3-TTS daemon, which ignores it; fix in the daemon or remove the control. |
| 524 | PAN-2625 | XS | medium | ok |  |  | auto-run /pan-new-project on project creation + setup banner, checklist, teaching empty states, and a guided demo issue |
| 524 | PAN-5577 | S | medium | ok |  |  | Settings Voice input device, output device and volume are saved to localStorage but nothing reads them. |
| 526 | PAN-2582 | M | medium | ok |  |  | show slot assignments on the vBRIEF DAG + unify swarm/tiered terminology (Lead/Crew or Trunk/Lanes) |
| 527 | PAN-2566 | L | medium | ok | ✓ |  | Triage list of genuine Traycer capability gaps; a container for child issues, not directly workable. |
| 528 | PAN-2565 | M | medium | ok |  |  | Multi-agent conversations: N agent sessions in one task surface with agent-to-agent messaging |
| 529 | PAN-3735 | S | medium | ok |  |  | Sandboxed pan CLI reports 'dashboard down, run pan up' when the real cause is no network; sends agents down the wrong path. |
| 531 | PAN-3054 | M | medium | ok |  |  | Benchmark matrix, redesigned 2026-09-29 as E6 of the model-routing PRD; its medians feed PAN-4364 and PAN-4367 |
| 532 | PAN-2977 | M | medium | ok |  | PAN-2976 | Settings surface that detects installed ACP CLIs, renders the capability checklist, and guides login without a manual terminal. |
| 533 | PAN-2557 | M | medium | ok |  |  | project-level 'Restart All' context action |
| 537 | PAN-3772 | XS | medium | ok |  |  | Conv view renders Claude Code's synthetic 'no visible output' nudge as an operator message; should read as plumbing. |
| 538 | PAN-3853 | S | medium | needs-refinement |  |  | Review synthesizer self-declared an operator override; that override door was deleted by the cut — verify on the PR-review path |
| 539 | PAN-3830 | S | medium | ok |  |  | OpenCode provider: curate picker models via Settings favorites (OpenRouter pattern) instead of listing every discovered model |
| 540 | PAN-4924 | S | medium | ok |  |  | linked-machines.mdx promises switch model for running conversations; dashboard disables it. Fix docs or add the control. |
| 541 | PAN-4367 | M | medium | ok |  |  | Replace inherited capability scores for Sonnet 5.5, GPT-6 Sol/Luna with measured ones; eval harness has closed |
| 542 | PAN-2443 | M | medium | ok |  |  | OpenTelemetry GenAI semconv |
| 543 | PAN-2442 | M | medium | ok |  |  | Agent Client Protocol (ACP) as Overdeck's structured control plane |
| 544 | PAN-2409 | M | medium | ok |  |  | enforce the workspace boundary |
| 545 | PAN-5145 | S | medium | ok |  |  | CLIProxy oauth-model-alias hides gpt-6-sol, gpt-5.6-terra and gpt-5.6-luna by their own ids on claude-code. |
| 546 | PAN-5201 | XL | medium | ok |  |  | Speaker-aware STT: diarizing engines (Speechmatics, AssemblyAI, Muse, Voxtral, NeMo) and one VoiceSettings contract. |
| 547 | PAN-2392 | M | medium | needs-refinement |  |  | Standing Crew survives; panel becomes a cost view from cost_events + tier-metrics; verdict/escalation columns need a new source. |
| 548 | PAN-2335 | XS | medium | ok |  |  | chore: review the full open backlog for junk/stale/nonsensical issues |
| 550 | PAN-3767 | S | medium | ok |  |  | Model switch could hang at 'Saving…'; onError toast landed, remaining work is reproducing the hang on a healthy server. |
| 551 | PAN-3615 | S | medium | needs-refinement |  |  | TTS silent 9+ days from four stacked failures; three already fixed, only follow-ups remain — rescope to what is left. |
| 552 | PAN-3558 | S | medium | ok |  |  | Subagent rail shows no model or provider, so mixed-model orchestration needs a transcript open per row to see what it is running. |
| 555 | PAN-3058 | M | medium | ok |  |  | Ship named crew presets that populate the whole tiered_execution block so operators don't hand-build the crew table. |
| 556 | PAN-2288 | L | medium | ok |  |  | tmux managed-server: lossless auto-migration of dirty-founded servers + boot-time ensure call |
| 561 | PAN-4366 | M | medium | ok |  |  | Plan the Haiku 4.5 successor and give workhorse:cheap a consumer or drop it; gated on E4 summary-faithfulness |
| 562 | PAN-5314 | S | medium | ok |  |  | CodeRabbit follow-up on PR #5313 (CLIProxy pool): body-read timeout, cache-miss coalescing, reset timestamps. |
| 563 | PAN-5267 | S | medium | ok |  |  | CodeRabbit follow-up on PR #5266: escalation limit and caching transient GraphQL errors as missing issues. |
| 563 | PAN-5892 | S | medium | ok |  |  | Phone Delete account should open the web account page instead of calling DELETE /v1/account, which now 403s. Follows PR #5889. |
| 564 | PAN-2004 | M | medium | ok |  |  | Resumable Planning node: double-click a planned issue's Planning to resume the planning agent |
| 565 | PAN-5896 | S | low | ok |  |  | Record Fly Sprite runtime as compute cost events; the Sprites provider (PAN-5838) has merged. |
| 566 | PAN-5910 | L | medium | ok |  |  | Run work agents on Fly Sprites (pan start --remote --machine sprites); split from PAN-5838, which has merged. |
| 569 | PAN-5912 | M | medium | ok |  |  | Dashboard and doctor surfaces for Sprites: add-Sprite dialog, machine picker option, paid band, doctor token row. |
| 570 | PAN-1967 | M | medium | needs-refinement |  |  | Flywheel must re-validate (re-plan) pre-cutover plans before implementing them |
| 571 | PAN-1965 | M | medium | ok |  |  | Project pipeline view: true-state buckets + lens reconciliation (pipeline as exception queue) |
| 572 | PAN-1937 | M | medium | ok |  |  | feat: data export |
| 573 | PAN-1926 | M | medium | ok |  |  | --big flag to lift strike's precision-only scope guard (operator-authorized larger strikes) |
| 574 | PAN-1916 | M | medium | ok |  |  | configurable web search providers (Exa, Tavily, Brave, Perplexity) |
| 575 | PAN-1854 | M | medium | ok |  |  | Define handoff strategy for large conversations: external vs source authoring + tail-biased read |
| 576 | PAN-1853 | M | medium | ok |  |  | Surface a transcript-size warning on growing conversations (2 MB warn / 10 MB strong-nudge tiers) |
| 577 | PAN-1852 | XS | medium | ok |  |  | Capability-tiered work-agent model selection: difficulty→capability-floor routing from benchmark-anchored eval data |
| 578 | PAN-1844 | M | medium | ok |  |  | Deep-linkable Command Deck: reflect selected issue/agent in the browser URL + make activity notifications link to the specific view |
| 579 | PAN-5202 | XL | medium | ok |  | PAN-5201 | Flux: experimental live meeting page capturing open items, ticket proposals and diagrams. Depends on PAN-5201. |
| 580 | PAN-5141 | M | medium | ok |  |  | Reviewer pairing code: multi-day, reusable, restart-safe code so app store review can pair unattended. |
| 582 | PAN-1839 | M | medium | ok |  |  | Settings → Providers: show each provider's default harness in the collapsed row (no expand needed) |
| 583 | PAN-1776 | M | medium | ok |  |  | Hot-updatable message delivery: version-stamped supervisors + server-side delivery logic |
| 587 | PAN-4409 | M | medium | ok |  |  | okf v0.2.0 is vendored (PAN-6596 merged). Left: injector filters and trust tiers, --ingest/--lint/--review, conditional ensureMnemos. |
| 588 | PAN-4410 | M | medium | needs-refinement |  | PAN-4409 | Migrate overdeck-knowledge to OKF v0.2; set code_repo before the first migrate or sync stays a no-op. Open: who pushes direct commits. |
| 589 | PAN-2978 | S | medium | ok |  | PAN-2976, PAN-2977 | Opt-in per-agent install recipes for ACP CLIs from the setup UI; deliberately separated for its supply-chain trust decision. |
| 590 | PAN-4878 | XS | low | ok |  |  | Delete dead ox curl installer in prereqs registry; PAN-4852 builds ox from the pinned fork commit, so ~/.local/bin/ox is never used. |
| 591 | PAN-1754 | M | medium | ok |  |  | surface + edit the host claude CLI default model (~/.claude/settings.json) from the Settings page |
| 593 | PAN-1750 | M | medium | ok |  |  | UAT assembly/conflict agent |
| 594 | PAN-1748 | M | medium | ok |  |  | reuse uat-assembly conflict resolutions across generations (rerere or resolution replay) |
| 596 | PAN-1685 | XS | medium | ok |  |  | Show model capability icons in conversation dialogs + complete per-model vision (supportsImages) audit |
| 599 | PAN-1657 | M | medium | ok |  |  | feat: one-off double-check reviews with a user-specified agent/harness + settings-managed default reviewer |
| 600 | PAN-1656 | M | medium | ok |  |  | Skills page: make it a full management surface (browse, review, edit, scope, sync status) |
| 600 | PAN-6420 | S | low | ok |  |  | Design Mode Send to throws in a pane window (no DeckNavigationProvider); fix reuses PAN-6404's created-conversation message. |
| 601 | PAN-1655 | M | medium | ok |  |  | Skills: scope by audience AND by agent role (conversation/work/review/ship/plan/test), sync accordingly |
| 601 | PAN-6424 | M | low | ok |  |  | Dirty pane window can't follow a dashboard restart to a new origin; carry drafts across or show a clear moved state. |
| 602 | PAN-1654 | XS | medium | ok |  |  | run lint:skills from source via tsx, skip CLI dist build (salvaged from PAN-1615 workspace) |
| 603 | PAN-1653 | XS | medium | ok |  |  | batch local embedding in buildDocsIndex (salvaged from PAN-1617 workspace) |
| 604 | PAN-5309 | S | low | ok |  |  | CodeRabbit minor findings on the PAN-5283 Flywheel page redesign; verify each against main before fixing. |
| 605 | PAN-5308 | S | low | ok |  |  | CodeRabbit findings on the PAN-5282 CLIProxy v8 upgrade: config-write ordering, Windows upgrade staging. |
| 609 | PAN-1545 | XS | medium | ok |  |  | New Terminal button |
| 610 | PAN-1542 | XS | medium | ok |  |  | Spawn-refusal modal: render the three-button workflow on dirty-workspace 409 |
| 613 | PAN-1485 | S | medium | needs-refinement |  |  | Remaining scope after #4655 auto-settle: day-10 archive + favorite clearing; close-or-keep is an operator call. |
| 613 | PAN-5578 | XS | low | ok |  |  | pan-tts SKILL.md and EXTERNAL-EVENT-STREAM.md cite a private sidecar, port 3000, 2048-dim embeddings, stale catalog. |
| 615 | PAN-1443 | M | low | stale |  |  | Specs live directly under .pan/specs now; only check that no stale legacy files remain under docs/prds/ |
| 616 | PAN-1442 | M | medium | ok |  |  | Follow-up to PAN-829: voice-sampler.html cleanup in pan-tts repo |
| 618 | PAN-1223 | M | medium | ok |  |  | Auto-update for users in the field (npm + desktop binaries) |
| 619 | PAN-1165 | M | medium | ok |  |  | Lightweight review path for small/trivial PRs |
| 620 | PAN-1151 | XS | medium | ok |  |  | Anthropic Enterprise auth: distinguish from consumer subscription for Pi+Anthropic harness gating |
| 621 | PAN-4360 | S | medium | ok |  |  | Add pan claude upgrade and offer the Claude Code upgrade in pan install / pan sync; PAN-4359 has closed |
| 621 | PAN-5911 | M | medium | needs-refinement |  |  | Park idle Sprite links so Sprites pause instead of being destroyed; several design decisions still open in the body. |
| 624 | PAN-1037 | M | medium | ok |  |  | Retire 'planning-' tmux prefix |
| 627 | PAN-3157 | XS | medium | ok |  |  | Rescoped: Awareness rail should show conv-flywheel as the Flywheel with its last tick (derive-status.ts) and link to /flywheel. |
| 628 | PAN-5067 | M | medium | ok |  |  | Skill overrides: bad-YAML issue file is overwritten on write (data loss), license detection gaps, Pi ignores --pack silently. |
| 629 | PAN-4908 | S | low | ok |  |  | Other remote-not-enabled messages name no file and the dead verb 'pan remote setup'; reuse PAN-4905's remoteEnabledHint(). |
| 630 | PAN-5130 | S | medium | ok |  |  | pan project add gains --issue-prefix for any tracker; --linear-team becomes a deprecated alias. Follow-up to closed PAN-51. |
| 631 | PAN-947 | M | medium | ok |  |  | feat: project management actions in unified sidebar |
| 633 | PAN-903 | M | medium | ok |  |  | Detect ~/.claude.json corruption on startup and surface it in the dashboard |
| 635 | PAN-901 | XS | medium | ok |  |  | Settings: add Maintenance panel with Claude Code Organizer + Config Editor quick-launch |
| 637 | PAN-4308 | S | medium | ok |  |  | Settle reaped Fly remote transcripts into the Session Vault; PAN-4295 auto-reap landed, still blocked by PAN-2609 (engine). |
| 640 | PAN-675 | M | medium | needs-refinement |  |  | Deacon: detect API rate-limit events, surface on dashboard, auto-restart when window resets |
| 641 | PAN-654 | L | medium | ok |  |  | Project Setup Wizard |
| 642 | PAN-649 | M | medium | ok |  |  | Render Excalidraw drawings inline in Claude Code conversations |
| 643 | PAN-637 | XS | medium | ok |  |  | Direct issue kickoff (skip planning) from dashboard UI |
| 645 | PAN-613 | M | medium | needs-refinement |  |  | Investigate thinking effort levels for agents |
| 651 | PAN-531 | XS | medium | ok |  |  | PAN: Windows Electron support (WSL2 required) |
| 652 | PAN-452 | M | medium | ok |  |  | Conversation input bar |
| 653 | PAN-450 | M | medium | ok |  |  | Adopt remaining Effect patterns |
| 655 | PAN-5154 | L | low | needs-refinement |  |  | GitHub account, token and host per owner (work accounts, GHES). Not scheduled; needs a PRD first. |
| 656 | PAN-1066 | M | medium | ok |  |  | Complete PAN-1048 R5: retire dispatchParallelReview body and specialists.ts module |
| 660 | PAN-2936 | M | low | ok |  |  | Handle loop.max_steps_exceeded: detect and nudge agents to continue instead of stranding them |
| 661 | PAN-4373 | M | medium | ok |  |  | Optional Jev relevance filter for prompt-time memory injection candidates; both prerequisites have closed |
| 662 | PAN-2868 | M | low | ok |  |  | Desktop window opens at fixed 1400×900 |
| 663 | PAN-2767 | M | low | ok |  |  | Expose Codex app-server conversation controls in the dashboard |
| 664 | PAN-2679 | M | low | ok |  |  | conv-lookup skill: resolve transcripts for codex and pi harness conversations |
| 665 | PAN-2662 | M | low | ok |  |  | Add project context-menu actions scoped to issues currently in the pipeline |
| 666 | PAN-2645 | M | low | ok |  |  | Add opt-in Observation-first conversation view |
| 667 | PAN-2635 | XS | low | ok |  |  | pay down the 152-error src/dashboard/server typecheck debt |
| 668 | PAN-5066 | M | medium | ok |  |  | Project skills in .pan/skills skip the CLI workspace fallback, never refresh, lose to bundled skills, and never reach Codex/Pi. |
| 670 | PAN-4350 | M | medium | needs-refinement |  |  | Re-dispatch budget for foreman items; issue itself flags an unresolved conflict with the no-stored-state rule |
| 671 | PAN-4003 | L | medium | ok |  |  | Parked: delete the ohmypi/omp harness, keep Pi; obsoletes 10 open ohmypi issues and shrinks PAN-3958's CH-7 scope |
| 672 | PAN-4368 | S | medium | ok |  |  | Operator-run checklist: verify Sonnet 5.5 across switch-model, fork and compaction (model-locked thinking blocks) |
| 673 | PAN-2622 | M | low | ok |  |  | cloister.toml materializes ALL defaults into the user file |
| 674 | PAN-2600 | XS | low | ok |  |  | Retire the Codex TUI path after app-server burn-in (no-loss audit gate) |
| 675 | PAN-2533 | XS | low | ok |  |  | UAT workspace magic-link login 502: Traefik picks unreachable panopticon IP for multi-homed fe/api |
| 677 | PAN-2514 | M | low | ok |  |  | Claude Code Traffic Inspector |
| 680 | PAN-2449 | M | low | ok |  |  | start-planning: GITHUB_REPOS env shadows projects.yaml github_repo; unknown IDs fall through to Linear and plan the wrong issue |
| 682 | PAN-3940 | XL | low | ok | ✓ |  | Parked epic: event-driven plugin/hook system on pipeline-notifier + hygiene-scheduler; do not pick up until the journal has soaked |
| 682 | PAN-5608 | S | low | ok |  |  | Orders routes resolve .pan from raw project.path, CLI via issue_routing; latent split for routed projects. Never fired yet. |
| 684 | PAN-2406 | S | low | ok |  |  | Remaining scope: findAllWorkspacePaths must also enumerate -strike-wt and named-suffix worktrees; gaps 1 and 3 are moot. |
| 686 | PAN-4823 | XL | medium | ok | ✓ |  | Epic: Capacitor phone client for Anywhere without Tailscale; 15 children filed (#4828-4843); OD-1 settled; PAN-4774 done. |
| 687 | PAN-2353 | M | low | needs-refinement |  |  | Overdeck Anywhere P1b: Hermes external-agent bridge (scoped API + Fly 6PN) |
| 688 | PAN-5518 | S | medium | needs-refinement |  |  | roles.<role>.harness validates but no pipeline spawn reads it; CLI help says it is a default. Needs honor-or-retire decision first. |
| 689 | PAN-3133 | S | low | ok |  |  | Evaluation spike for TRON encoding of prompt-bound xBRIEF payloads; savings are modest today since agents get a bounded slice. |
| 690 | PAN-5082 | XL | medium | ok |  |  | Move every MCP surface to SDK v2 for the 2026-07-28 spec while keeping 2025-11-25 clients; time it on PAN-5083 data. |
| 692 | PAN-2282 | M | low | ok |  |  | Conversation view shows no history for ohmypi-harness conversations |
| 693 | PAN-2091 | XS | low | ok |  |  | delete dead IssueCockpitBody cockpit subtree (8 files, superseded by IssueMissionControl) |
| 694 | PAN-2085 | M | low | ok |  |  | Auto-isolate conversations in a lightweight git worktree (Conductor-style workspaces) |
| 696 | PAN-2083 | M | low | ok |  | PAN-1592 | Composer: a failed first send leaves the text in BOTH the composer box and the retry outbox |
| 698 | PAN-2074 | XS | low | ok |  |  | research: evaluate ponytail (DietrichGebert/ponytail) for prompt compression and consider building in-house |
| 700 | PAN-2006 | M | low | ok |  |  | Pipeline semantics lock-down: Definition of Ready, pickup gates (parked/vetoed/blocks-main), unblock override, and Run definition |
| 700 | PAN-5487 | XS | low | ok |  |  | pan scope --help says it moves xBRIEF files; the code rewrites status fields in place. Reword 5 descriptions. |
| 701 | PAN-5550 | XS | low | ok |  |  | pan reload --force is a no-op and help plus core-commands.mdx still claim a deploy-window bypass; remove or define it. |
| 702 | PAN-2005 | M | low | ok |  |  | Backlog Sequencer: Pickup Forecast |
| 703 | PAN-2002 | XS | low | ok |  |  | [HUMAN-ONLY] Sign & notarize the macOS desktop build (Apple Developer ID) |
| 704 | PAN-1999 | M | low | ok |  |  | Backlog Sequencer: one sequencer per project (currently a single global runner scoped to PAN) |
| 708 | PAN-1958 | M | low | ok |  |  | Source-tagged programmatic delivery into pi conversation agents (extension sendUserMessage + input.source) |
| 709 | PAN-1907 | M | low | ok |  |  | Generalize ToS gate: block ALL non-Claude-Code harnesses from Anthropic-subscription models; gray out + non-selectable + validate every… |
| 712 | PAN-1782 | M | low | ok |  |  | Handoff forks stall at "Injecting…" then die on double 300s summary timeout |
| 714 | PAN-1646 | M | low | ok |  |  | Rabbit-hole drift detection and lift-to-new-conversation |
| 715 | PAN-1643 | M | low | ok |  |  | Extend local Ollama support to Codex + Claude Code harnesses and dashboard model picker |
| 716 | PAN-1592 | M | low | ok |  |  | Composer: make ephemeral composer state reload-durable (pasted images + unsent/failed message text) |
| 717 | PAN-1581 | M | low | ok |  |  | Duplicate skills in picker: code-review collides with official plugin; beads/pan-flywheel/pan-handoff doubled across project+user sync |
| 718 | PAN-1533 | M | low | ok |  |  | Fork-into-worktree from conversation branch chip |
| 719 | PAN-1483 | XS | low | ok |  |  | Distinguish general-use skills from Panopticon-only dev skills in pan sync |
| 720 | PAN-1482 | M | low | ok |  |  | Token spend report should aggregate data from repo, not just local machine |
| 721 | PAN-1481 | M | low | ok |  |  | Add cost-event telemetry for Caveman token savings |
| 722 | PAN-1356 | M | low | ok |  |  | Extend the memory Observation pipeline to ad-hoc conversations |
| 723 | PAN-1242 | M | low | ok |  |  | Create a new issue directly from a kanban column |
| 724 | PAN-1222 | M | low | ok |  |  | Project-templated DB lifecycle: auxiliary databases + seed refresh from prod |
| 725 | PAN-1208 | M | low | ok |  |  | Polyrepo: support non-feature 'main' workspaces alongside feature-* |
| 728 | PAN-4298 | XL | low | needs-refinement |  |  | Anywhere paid tier: run agents on hosted Fly capacity; tenant isolation, credentials, metering open; PAN-1676 unbuilt |
| 729 | PAN-1152 | XS | low | ok |  |  | Remove PANOPTICON_DEV env-var persistence |
| 732 | PAN-1123 | XS | low | ok |  |  | Channels delivery: surface failures, add fallback toggle, route conversations through channels |
| 733 | PAN-1121 | M | low | ok |  |  | Context bloat: agents receive oversized prompts that exceed tool limits and force immediate compaction |
| 734 | PAN-4248 | L | medium | ok |  |  | List, pull and delete local Ollama models (size, store, in-use) in CLI, dashboard and doctor; PAN-1641 sidecar has merged. |
| 735 | PAN-1117 | M | low | ok |  |  | Memory: pinned docs (long-form doc chunking + retrieval) |
| 736 | PAN-1116 | M | low | ok |  |  | Memory: cross-project search mode |
| 737 | PAN-1065 | M | low | ok |  |  | Validate issueId at every shell-string interpolation site (defense in depth) |
| 740 | PAN-3971 | L | low | ok |  |  | Overdeck-native artifact pages (pan artifact publish + state door + dashboard listing); body says backlog only, Claude artifacts work today |
| 740 | PAN-6563 | M | low | ok |  |  | Basalt (Blackwell local inference) as a provider beside Ollama; live check needs Blackwell hardware the host lacks. |
| 745 | PAN-3823 | XS | low | needs-refinement |  |  | Image-only report titled "pan sync issue"; needs the command, output text, and expected behavior |
| 746 | PAN-1049 | M | low | needs-refinement |  |  | Spike: evaluate Tauri v2 desktop shell |
| 747 | PAN-984 | XS | low | needs-refinement |  |  | Evaluate context-mode MCP server as session continuity + search layer |
| 748 | PAN-5431 | XS | low | ok |  |  | CodeRabbit minor follow-up on PR #5429 (PAN-5424): RELEASING.md direct vs transitive deps wording; native path in a test assertion. |
| 748 | PAN-5629 | XS | low | ok |  |  | 3 Minor CodeRabbit findings on merged PAN-5599 PR #5627: order-book docs wording and a post-backfill detail snapshot. |
| 748 | PAN-6188 | XS | low | ok |  |  | 1 Minor CodeRabbit doc finding on merged PAN-6182 PR #6186: asset-recovery note says blob: failures never reload; fix wording. |
| 748 | PAN-6408 | XS | low | ok |  |  | 1 Minor CodeRabbit finding on merged PAN-6385 PR #6406: ConversationHeader query key needs one failure contract; fix or close. |
| 749 | PAN-962 | M | low | needs-refinement |  |  | Post-PAN-946: vBRIEF lifecycle follow-up plan |
| 751 | PAN-5365 | S | low | needs-refinement |  |  | MCP memory_add gains a source param now that PAN-5360 shipped; the supersedes-on-agent-surface decision is still open. |
| 753 | PAN-908 | M | low | ok |  |  | PAN-908: Make work-agent spawn limits configurable and overridable |
| 754 | PAN-898 | M | low | ok |  |  | Dashboard polling and WebSocket efficiency: remaining audit findings |
| 755 | PAN-853 | L | low | needs-refinement |  |  | Evaluate terminal-bench@2.0 custom agent harnesses for Panopticon integration |
| 758 | PAN-4347 | S | low | ok |  |  | pan done appends continue.json decisions to the PR body so significant decisions outlive the workspace |
| 759 | PAN-797 | M | low | needs-refinement |  |  | Cost display: cache write tokens not shown separately; investigate Claude Code discrepancy |
| 760 | PAN-4275 | S | low | ok |  |  | Prove a local Ollama model can finish a real work-agent task; gemma4:12b made zero tool calls. PAN-1641 has merged. |
| 760 | PAN-6568 | S | low | ok |  |  | okf viewer "Referenced from" list from references/inbound.yaml; blocked until eltmon/okf#14 defines the file format. |
| 761 | PAN-2836 | M | low | needs-refinement |  |  | Placement presets now belong on eltmon/okf#4 after the OKF v0.2 redesign; migrate verb collides; re-scope or move upstream |
| 762 | PAN-790 | L | low | ok |  |  | PAN-789: Eliminate remaining TanStack Query polling |
| 763 | PAN-786 | M | low | ok |  |  | Post planning Q\&A answers as issue comment |
| 768 | PAN-773 | XS | low | ok |  |  | Design prompt-style overlays with model hierarchy and scoped toggles |
| 769 | PAN-772 | M | low | stale |  |  | Auto-resume ladder paths it names are gone; terminal-stack consistency now means the Herdr/tmux contract in TERMINAL-BACKENDS.md |
| 771 | PAN-769 | M | low | stale |  | PAN-750 | Phase-transition history no longer accumulates in a record; a churn metric would be rebuilt from PR review cycles or the pipeline journal |
| 772 | PAN-765 | M | low | ok |  |  | Preserve trailing zeros in cost displays |
| 774 | PAN-4425 | M | low | ok |  |  | Deft fork work in eltmon/directive (env off switch, external-orchestrator mode); outside the overdeck pipeline |
| 777 | PAN-750 | L | low | ok |  |  | Complete Metrics Page Redesign |
| 782 | PAN-735 | M | low | ok |  |  | Settings page: review and configure overridden subagent model files |
| 783 | PAN-730 | M | low | ok |  |  | Add provider account telemetry for credits, balances, and usage |
| 784 | PAN-701 | XS | low | ok |  |  | Quick-Create conversation via keystroke using Conversations-page default model |
| 785 | PAN-663 | XS | low | ok |  |  | Workspace frontend containers not auto-started for panopticon-cli self-hosted workspaces |
| 787 | PAN-622 | M | low | ok |  |  | YAML workflow DAGs: custom per-project pipeline definitions |
| 788 | PAN-623 | M | low | ok |  |  | Multi-channel workflow triggers: Slack, Discord, Telegram, GitHub webhooks |
| 792 | PAN-591 | XS | low | ok |  |  | Integrate Karpathy LLM guidelines into all Panopticon CLAUDE.md templates |
| 796 | PAN-568 | M | low | ok |  |  | Kanban: Show workspace and tmux session counts in stats |
| 798 | PAN-564 | M | low | needs-refinement |  |  | Reopened: cleanup called it fixed on main (menu opens upward, capped), but the verifier was unsure; confirm before work. |
| 805 | PAN-461 | M | low | ok |  |  | Deep-wipe multi-step progress dialog |
| 809 | PAN-2346 | XS | low | ok |  |  | docs: refresh AGENT_TYPES_INDEX.md to the post-Cut taxonomy in ROLES.md (xBRIEF items, foreman, conv-flywheel, worker role). |
| 810 | PAN-2345 | XS | low | ok |  |  | docs: rewrite pan-done.md against done.ts + done-preflight.ts; fix continue path; point MERGE link at MERGE-WORKFLOW.md. |
| 811 | PAN-2344 | XS | low | needs-refinement |  |  | docs: rewrite KANBAN-MODEL.md for the current pipeline; relabeled needs-rescope, so scope must be restated before work. |
| 812 | PAN-2343 | XS | low | ok |  |  | docs: rewrite MISSION-CONTROL.md: state label from deriveStateLabel, membership, liveness.ts; review_status table is gone. |
| 814 | PAN-2071 | XS | low | ok |  |  | docs: add user-facing page for the Hooks system |
| 815 | PAN-2068 | XS | low | ok |  |  | docs: add user-facing page for Caveman (agent output compression) |
| 816 | PAN-2067 | XS | low | ok |  |  | docs: add user-facing page for RTK (Bash output compression) |
| 817 | PAN-1684 | XS | low | ok |  |  | build full marketing kit + plan (SEO, video list, channels) from MARKETING.md seed |
| 818 | PAN-1683 | XS | low | ok |  |  | docs: canonical agent session-prefix registry + reconcile role taxonomy (ROLES.md/AGENT_TYPES_INDEX/CLAUDE.md) |
| 819 | PAN-1474 | M | low | ok |  |  | Add ACKNOWLEDGEMENTS doc |
| 820 | PAN-1469 | M | low | ok |  |  | End-to-end review and consolidation of all project documentation |
| 821 | PAN-674 | XS | low | ok |  |  | docs: add glossary of Panopticon domain terms |
| 824 | PAN-106 | M | high | stale |  |  | Cost prediction/estimation for in-progress work |
| 825 | PAN-262 | M | high | stale |  |  | Refactor post-merge lifecycle into composable, idempotent operations |
| 826 | PAN-176 | M | high | stale |  |  | PAN-176: Hook-enforced delegation guardrails for specialist agents |
| 829 | PAN-304 | S | medium | stale |  |  | closeLinearDirect returns stepOk even when state update never happens |
| 831 | PAN-244 | S | medium | needs-refinement |  |  | Reopened: deep-wipe now removes worktree and branches; only a rare fallback path skips the prune. Narrow scope to that path. |
| 832 | PAN-4332 | M | low | ok |  |  | Interop: continue t3code sessions in Overdeck and back via native transcripts; PAN-2609 Phase A has closed |
| 833 | PAN-113 | S | medium | stale |  |  | Dashboard 'Start Agent' returns success before verifying agent actually started |
| 834 | PAN-49 | XS | medium | stale |  |  | Fix CloisterService tests that require real runtime |
| 835 | PAN-294 | M | medium | stale |  |  | Surface module initialization errors as system-level, not per-issue |
| 837 | PAN-277 | M | medium | stale |  |  | Session reasoning capture & collaborative PRD refinement |
| 839 | PAN-255 | M | medium | stale |  |  | Agents lack awareness of MCP tools |
| 840 | PAN-252 | XS | medium | stale |  |  | Disable Sync with Main button when workspace is up to date |
| 841 | PAN-243 | M | medium | stale |  |  | Audit dashboard actions: ensure all are available via CLI |
| 843 | PAN-54 | L | medium | stale |  |  | e2e command for full workflow integration test |
| 845 | PAN-37 | M | medium | stale |  |  | Support external PR selection for merge-agent |
| 848 | PAN-2775 | S | low | needs-refinement |  |  | Stale: targets boot-correlated reaping (boot reconciliation) deleted by the PAN-3917 cut (ca15def); re-triage or close |
| 849 | PAN-5033 | XS | medium | ok |  |  | OpenClaw Connect a bot snippet omits hooks.allowConversationAccess, so the needs-you summary stays off with no message. |
| 850 | PAN-3505 | XS | low | needs-refinement |  |  | Stale: targets the flywheel state write door deleted by the PAN-3917 cut (ca15def); re-triage or close |
| 851 | PAN-5043 | S | medium | ok |  |  | Commit the phone-app iOS Simulator harness (Miniflare connect stand-in, stub account service, rig steps) built twice by hand. |
| 852 | PAN-5065 | L | medium | ok |  |  | Opt-in mode where a project's agents and gates stop seeing ~/.overdeck.env keys the project did not list. |
| 853 | PAN-3321 | XS | low | stale |  |  | Stale: targets pan unstick deleted by the PAN-3917 cut (ca15def); re-triage or close |
| 856 | PAN-299 | M | low | stale |  |  | Granular session state persistence across context compaction |
| 857 | PAN-298 | M | low | stale |  |  | Auto-detect package manager and runtime in workspace setup |
| 858 | PAN-297 | M | low | stale |  |  | Workspace templates: pre/post tool hooks for auto-format, typecheck, lint |
| 860 | PAN-271 | M | low | stale |  |  | Auto-assign Linear project from project config when creating issues |
| 863 | PAN-228 | M | low | stale |  |  | Shift-left post-edit diagnostics |
| 864 | PAN-227 | M | low | stale |  |  | Phase gate validation |
| 865 | PAN-198 | M | low | stale |  |  | Structured audit trail for agent actions |
| 866 | PAN-190 | M | low | stale |  |  | PAN-190: Specialized reviewer prompts (industry best-practice checklists) |
| 872 | PAN-55 | M | low | stale |  |  | Track specialist costs with time period filtering |
| 873 | PAN-44 | M | low | stale |  |  | Planning should fetch ALL issue context: comments, attachments, linked issues, discussions |
| 881 | PAN-5908 | XS | low | needs-refinement |  |  | Auto-filed CodeRabbit follow-up for PR #5901; same finding as PAN-5909 item 1. Close as duplicate of PAN-5909. |
| 883 | PAN-2028 | M | low | needs-refinement |  |  | Subsumed by PAN-4003 (OMP harness removal): per-provider cost grouping keyed on omp |
| 884 | PAN-2025 | M | low | needs-refinement |  |  | Operator decision drops Oh My Pi harness support (removal tracked in PAN-4003); close this ohmypi follow-up as won't-do. |
| 888 | PAN-5449 | M | low | ok |  |  | Unblocked: PAN-4590 sast gate merged. A skipped sast scan renders as a green pass; add skipped state + findings list. |
| 889 | PAN-5434 | M | low | ok |  |  | Codex apply_patch post-edit Semgrep scan; needs a hooks.json composer shared with SageOx. PAN-4591 merged; live Codex probe first. |
| 890 | PAN-5453 | M | low | ok |  |  | One-time $3 Creem 'Extra 50 GB relay' product, per-account relayCapBytes and a live entitlement push to connect. Billing landed. |
| 893 | PAN-5022 | L | medium | ok |  |  | Phone app: relay notification preferences to offline machines via the directory, and drop muted pushes on the phone. |
| 895 | PAN-5029 | M | medium | needs-refinement |  |  | Grok Build Tailscale reach can't work: pan mcp serve verifies tokens only against its own machine. Needs a design choice. |
| 896 | PAN-4842 | S | medium | ok |  |  | Phone app W-DOC: phone-app.mdx and updates to Anywhere, push, tailscale and service docs; finished last. |
| 897 | PAN-4851 | S | low | needs-refinement |  |  | Open question: opt-in Overdeck reviewer for Deft-pipeline issues; operator says low priority, do not plan or start without them |
| 898 | PAN-4887 | M | medium | ok |  |  | Phone app: let phone credentials reach linked machines (fleet Needs-you, linked-conv proxy, /ws/linked); PAN-4835 merged. |
| 899 | PAN-5207 | L | low | needs-refinement |  | PAN-5202 | Parked by the operator: Flux meeting bots for Zoom, Teams, Meet, Slack as a paid integration. Do not start. |
| 900 | PAN-5456 | M | low | needs-refinement |  | PAN-4297 | +100 GB hosted vault add-on; billing model (Creem per-unit vs variants) undecided; needs hosted vault PAN-4297 first. |
| 903 | PAN-5444 | XS | low | ok |  |  | Two Minor CodeRabbit findings left on merged PR #5443: semgrep repo rules resolve from event cwd; hook tests not isolated from Docker. |
| 904 | PAN-5405 | S | medium | ok |  |  | CodeRabbit follow-up on PR #5403: changes-query refetch after turns, Send menu keyboard/scheduling guard, tab-menu focus. |
| 905 | PAN-2423 | XS | low | stale |  |  | Likely fixed: rebuild now uses the PAN-3049 resolver (docker.ts:181) and reap has no hardcoded prefix; confirm and close. |
| 908 | PAN-5467 | XL | low | needs-refinement | ✓ |  | Docs epic: all 23 referenced child issues are closed and no open child remains; confirm the overhaul is done and close. |
| 909 | PAN-6455 | S | low | ok |  |  | Fixed by PAN-6448's PR #6454, now merged to main; close this issue. Do not pick up as separate work. |

## Rationale detail

### PAN-6469 (rank 1)

New in-pipeline issue with a live workspace and no prior rank, so it is pinned at rank 1; a contained MCP tool and route fix with reproduction and acceptance tests.

### PAN-6505 (rank 1)

New in-pipeline epic with a live workspace, so it is pinned at rank 1 beside PAN-6469 as the prior run did for in-pipeline work; it is a container scored by its 18 medium-impact P3 children, never picked itself. Its body defers the design and child PRDs to later, so it is needs-refinement until they are linked, and its campaign order book is in drain posture until the stable npm release checkpoint.

### PAN-6599 (rank 1)

New in-pipeline issue with no prior rank, so it is pinned at rank 1; a small, precisely located removal of two gates that refuse requested work.

### PAN-6600 (rank 1)

New in-pipeline issue with no prior rank, so it is pinned at rank 1; it restores a control the operator lost in PAN-5293.

### PAN-6606 (rank 1)

New and in pipeline (planning), so pinned at rank 1: the statusline flood keeps the whole account rate-limited, every agent's usage view fails, and the interim marker vanishes on a dashboard restart.

### PAN-5566 (rank 7)

New bug: operators choose Auto believing it gates destructive calls, and a project .pan.yaml can switch agents to bypass/full-access. Item 6 needs a decision (strip the keys or document); the text fixes are mechanical.

### PAN-6131 (rank 8)

New substrate issue ranked in the critical tier: since agent isolation went live, work agents on SSH remotes cannot push, which stops the pipeline for every MYN repo; the body gives a clear forwarded-push fix and acceptance tests.

### PAN-6133 (rank 8)

Rank held but condition set to needs-refinement and score lowered: PAN-6134 merged as #6191 on 2026-12-06 and implements this issue's first proposed fix (host-side upstream at workspace creation plus pre-launch repair), so the remaining work is to confirm a sandboxed agent can close items and then close this issue.

### PAN-6476 (rank 9)

Its prerequisite PAN-6177 merged (PR #6489, phase and whole-collection bounds), so the leaf-read timeouts here are now the remaining work for a spawn gate that cannot hang; rank 9 kept, dependency dropped.

### PAN-6497 (rank 9)

New CI flake that turns green PR test shards red, which bounces PRs back as verification feedback and slows every merge; it takes rank 9, freed by the closed PAN-6482, because a reliable CI suite is pipeline substrate and the fix is a scoped scaffolding change with clear acceptance.

### PAN-6527 (rank 9)

Raised from rank 11 to 9: a third occurrence on PAN-630 (PR #6540) on 2026-12-14 shows the stale-head read also hits the tests-requeued branch of requestReviewGuarded, not only already-passed, so every fix pushed right after an approval can strand an in-flight campaign issue until the Flywheel re-requests about 12 minutes later. The fix stays small (compare against the pushed branch tip), so it ranks with the other critical pipeline-stall fixes.

### PAN-6621 (rank 9)

New at rank 9 because a sub-pixel assertion failure on main delayed the release, making this small substrate repair a shipping blocker with no outstanding prerequisite.

### PAN-3522 (rank 10)

Raised from rank 79 to 10 because a new comment records two more restart loops on 2026-12-05 that stalled post-planning start retries (one start slipped 17.5 hours) and lost a conflict repair, so it now blocks the pipeline like PAN-5987 and PAN-6177 beside it.

### PAN-5625 (rank 10)

New bug with live evidence: the merge train and the per-PR auto-merge scheduler each defer to the other, so an approved, green PR in a new standalone GitHub project never merges. That blocks the pipeline's final step for every newly registered project, so it ranks with the other merge-path blockers. A 2026-11-24 comment adds that a PR merged by hand outside the train never runs the post-merge lifecycle, leaving the issue stuck in review; scope grows but the rank holds.

### PAN-5641 (rank 10)

New since the prior run. It is the last step before a polyrepo batch can merge: in-pipeline PAN-5637 and PAN-5638 fix admission and verdicts, but promote eligibility and the board still read one PR from the non-git MYN root. The fix site and the reuse of memberReposForProject are named, so it is ok and ranks just behind its in-pipeline siblings. Dependencies PAN-5637, PAN-5638 closed, so they are dropped from dependsOn; the rank stays because it already reflects the unblocked work.

### PAN-5819 (rank 10)

New substrate-improvement issue observed live on MIN-1161: a blocked verdict on a GitLab MR approved in an earlier round never opens the feedback gate, so the work agent stalls until the Flywheel forwards it by hand. That wedges the review loop for every GitLab project, so it sits in the critical tier beside PAN-5815 (polyrepo merge door). PAN-5792 (approval refresher blind to GitLab MRs) is the closest related fix.

### PAN-5864 (rank 10)

New substrate issue: the restore poll treats planning panes as stack users, so idle-stop and restore fight while MemAvailable sits below the soft reserve and quality gates queue. It stalls the whole pipeline under memory pressure and has a precise root cause and fix, so it ranks with the other critical pipeline blockers. A 2026-12-02 workaround (docker stop of 13 frontends) freed 7 GB and unblocked the gate queue, confirming the cost; rank holds.

### PAN-5987 (rank 10)

New substrate issue from the independent review of the merged PAN-5974 fix. A hung server is now retried every 5 minutes forever, a failed pan restart grants a false grace window, and a flapping server is treated as starved for 15 minutes; crash recovery of the dashboard depends on all three. It takes PAN-5974's slot in the critical tier and should absorb the two watchdog.ts findings of PAN-5988.

### PAN-6579 (rank 10)

New flaky-test issue: a one-test fix (explicit timeout or seeded store) for a CI red that hit PR #6555; PAN-6580 lists the same test in its acceptance, so it ranks just after that root-cause issue to avoid duplicate work.

### PAN-5926 (rank 11)

New, split out of PAN-5814, which fixes only the per-issue merge door. pinReadySetToReviewedHeads still demands an exact reviewed head, so any continue-file commit keeps an approved MYN feature out of every UAT batch until a new review. The fix reuses doorMergeChainRefusal, already on main, and needs a git runner in the ready-set deps. It ranks critical next to PAN-5814 because MYN ships only through the train.

### PAN-6062 (rank 11)

New substrate-improvement issue split from in-pipeline PAN-5925; it fixes the earlier, silent half of the same post-restart review stall, so it ranks beside PAN-5925 at 11 as critical pipeline-recovery work.

### PAN-6079 (rank 11)

Rank kept; its dependency PAN-5879 closed when #6078 merged the stale cost-hook bundle fix and CI bundle check, so it is now unblocked.

### PAN-6127 (rank 11)

New substrate-improvement bug seen live on PAN-6038: a merge commit on main hides the green run on its second parent, so close-out refuses a merged issue. Small, verified fix in dod-gate.ts; ranked beside PAN-5663, which fixes the same close-out check.

### PAN-6338 (rank 11)

New pipeline-stall bug with a named cause in ci-failure-feedback.ts and clear acceptance tests; it idled an approved PR for 56 minutes twice, so it ranks with the other critical stall fixes.

### PAN-6383 (rank 11)

New issue. The merge door's non-CLEAN single-repo path sends rebase and --force-with-lease instructions that launcher-git-guard refuses, so every approved PR behind main stalls until someone intervenes. PAN-5815 already fixed the polyrepo twin by having the server merge the target itself, so the fix is a well-scoped port; it sits in the critical merge-stall tier beside PAN-6062 and PAN-6079.

### PAN-4733 (rank 12)

Rank held: parent PAN-4732 (move heavy e2e out of the default shards) closed as completed on 2026-11-01, so this follow-up is now unblocked and next in line.

### PAN-5967 (rank 12)

Rank kept; its dependency PAN-5964 (GitLab deleted-branch merge detection) merged, so it is now unblocked and pickable.

### PAN-6341 (rank 12)

New issue, ranked beside PAN-6338: four dashboard route guards and the committed hook-bundle check caught most browser-epic PRs only in CI, each costing a CI round toward the verification-stuck streak. It is a small table-driven change with clear acceptance criteria, and its hook-bundle row becomes moot once PAN-6079 removes the committed bundle.

### PAN-6344 (rank 12)

Its dependency PAN-6343 merged (#6345) and closed, so the http-route-lists gate row now exists on main and this issue is unblocked; rank held at 12 beside sibling PAN-6341.

### PAN-4710 (rank 13)

New issue, ranked into the rank-10 slot beside PAN-4554. When pan start --plan auto finishes planning while the pipeline is busy, the deferred hand-off retries without the agent_count_high/memory_tight acknowledgement the first attempt sends, so it is refused below the ceiling until the attempt cap gives up with no operator signal; PAN-4663 and PAN-4670 sat three hours without work agents. It is substrate work with a precise root cause and testable ACs, but it carries needs-handoff (TENET-10), so it lands through a supervised handoff, and a manual second pan start is a working fallback, so it ranks high rather than critical.

### PAN-6346 (rank 13)

New substrate bug: the Flywheel watchdog nudges an idle-stopped loop every 20 minutes forever, each nudge costing a full orient pass. The fix is a one-line skill text change plus a watchdog test and docs, so it ranks at 13 with the other small substrate-hardening fixes; needs-handoff because it touches the Flywheel loop.

### PAN-4554 (rank 14)

New issue, ranked into the open rank-7 slot beside PAN-4553. The paved road (pan start with auto-planning) promises the work agent starts after planning finalizes, but on mind-your-now seven issues reached planned with no work agent, so every auto-planned start silently stalls until an operator re-runs pan start. It ranks high rather than critical because a manual second pan start is a working fallback, and it may share a cause with the PAN-4553 workspace-setup abort that preceded it. A 2026-11-14 comment adds an overdeck instance (PAN-5232), so it is not polyrepo-only; rank and importance unchanged because a second pan start still works. PAN-5526 (its likely root cause) merged on 2026-11-18, so the first step is to re-test and close if fixed; rank unchanged.

### PAN-5527 (rank 14)

Rank unchanged; PAN-5526 merged, so that dependency is removed and the remaining scope (resuming an interrupted promotion) can now be refined.

### PAN-5529 (rank 14)

Rank unchanged; PAN-5498 closed, so that dependency is removed.

### PAN-5983 (rank 14)

New bug: a stale start claim makes the post-planning hand-off retry stand down permanently, so planned issues never start without a manual pan start. It belongs with the PAN-5529/PAN-4710 auto-start hand-off cluster at rank 14 because it strands pipeline pickup.

### PAN-5994 (rank 14)

New substrate follow-up from the #5991 review (PAN-5964/PAN-5963, merged): a false merge match can close an issue wrongly, so it ranks with the other high merge-verification follow-ups at 14; AC is two concrete tests.

### PAN-6006 (rank 14)

Its dependency PAN-5990 merged (PR #6005) and closed, so it is now unblocked and takes rank 14 as the remaining reaper data-loss follow-up.

### PAN-6135 (rank 14)

New pipeline bug for polyrepo projects (seen on MIN-1211): a half-made workspace is not completed on retry and planning completion leaves a zero-commit root repo, so the work agent cannot start or finish; a manual workaround exists, so it ranks high rather than critical.

### PAN-4547 (rank 15)

Operator decision 2026-10-04 after the Flywheel closed 19 deployed issues by hand. With false DoD refusals fixed by PAN-4543, auto close-out only needs a patrol on the existing verify-on-main path and live settings. High because unclosed issues distort every pipeline view.

### PAN-5791 (rank 15)

New substrate issue ranked just behind its prerequisite: it routes eight GitHub PR listings through the polyrepo-aware helper that PAN-5789 adds, and until then the auto-merge scheduler schedules nothing for botland. Prerequisite PAN-5789 merged (PR #5793) on 2026-12-01, so this is now unblocked; rank holds.

### PAN-5794 (rank 15)

New CodeRabbit follow-up with one Major finding in project-pr-listing.ts: the approval refresher cannot refresh member PRs, so polyrepo approvals stay blind; ranked beside the comparable PAN-5787 follow-up. Prerequisite PAN-5789 merged (PR #5793) on 2026-12-01, so this is now unblocked; rank holds.

### PAN-5824 (rank 15)

New substrate issue: unshared glab polling exhausts the GitLab rate limit and the merge door refuses on 429. Each 429 clears within a minute, so it ranks with the high-tier merge fixes at 15 beside PAN-5792 and PAN-5809 rather than the critical never-clearing stalls.

### PAN-5863 (rank 15)

New substrate issue: close-out for polyrepo issues reads one primary-repo PR, so a fully merged MYN issue with no FE change cannot close. The fix is local to dod-post-merge-row.ts and reuses existing evidence, so it sits in the high tier beside the other polyrepo merge-door fixes.

### PAN-5868 (rank 15)

Rank unchanged; dependency PAN-5851 merged (#5861), so it is dropped from dependsOn and this issue is now unblocked.

### PAN-5915 (rank 15)

Rank unchanged: its dependency PAN-5876 (merge queue CI wait, PR #5914) merged on 2026-12-03, so the edit target now exists on main and it is unblocked.

### PAN-5916 (rank 15)

Rank unchanged: its dependency PAN-5876 (merge queue CI wait, PR #5914) merged on 2026-12-03, so the edit target now exists on main and it is unblocked.

### PAN-5917 (rank 15)

New. A pre-existing race in triggerMerge that PAN-5876's 15-minute CI wait widens: the queue walk, the Merge button and the auto-merge executor can each start one issue's merge. It touches merge-ops.ts only, so it does not have to wait for PAN-5876.

### PAN-5999 (rank 15)

New substrate bug with a concrete fix and tests: two linked issues fixed in one PR leave the second stuck in close-out and its residue unreaped. Sits with the other close-out gaps (PAN-5863, PAN-4547).

### PAN-6113 (rank 15)

New substrate issue: removes about 12 CI restarts a day and HEAD moves under verification, so it ranks with the high-impact pipeline-latency fixes.

### PAN-6129 (rank 15)

New substrate issue ranked with the high merge/pipeline fixes: resumed reviewers keep a stale sandbox that recreates a read-only config.lock in the primary git dir, and any isolation security fix such as PAN-6123 skips resumed agents until this lands.

### PAN-6339 (rank 15)

New: toChecksState reads a partial rollup as green and CANCELLED as red, so Flywheel and agent watchers merge, celebrate or rework on false notices; cause and tests are specified, and the cancellation volume from PAN-6113 makes it frequent.

### PAN-6464 (rank 15)

New substrate-improvement issue with measured evidence (three PRs on 2026-12-12 each lost 20-30 minutes to a second verify, review and CI round). Merging the CodeRabbit feedback into the review round removes a whole pipeline cycle per PR, so it sits in the same band as PAN-6114, which also cuts wasted CI restarts. It carries needs-handoff (TENET-10), so it goes through a supervised pan handoff, not autonomous pickup; the choice between the two designs is a planning decision, not missing scope.

### PAN-4511 (rank 16)

pan spawn is the foreman's pane-only item worker, so parallel waves cannot run any item through it on either backend. The test suite never asserts argv, so it stayed green. Small fix with a clear expected behavior.

### PAN-6000 (rank 16)

New follow-up to the in-pipeline UAT train fix. Three Major findings are concurrency holes in UAT promote and teardown, so it ranks with PAN-5995 (UAT train follow-ups) rather than the low CodeRabbit tail.

### PAN-6007 (rank 16)

New substrate bug in the rebase helper that pan done runs: it can publish a mid-rebase HEAD and silently drop .pan planning edits on conflict, so it ranks with the other pipeline-integrity follow-ups at 16; bug 1 closes with PAN-5754's PR #5993, bug 2 is a small independent --theirs fix plus test.

### PAN-6008 (rank 16)

New substrate-improvement bug with a concrete incident: two handoff reports never reached the Flywheel because delivery was refused during a permission dialog and never retried. Lost agent-to-agent messages stall the pipeline silently, so it ranks with the other high delivery-reliability fixes; the fix sites are named and the acceptance tests are clear.

### PAN-6012 (rank 16)

New bug found by the PAN-5960 smoke test: a failed kickoff counts as delivered and remote liveness reads the local backend, so a paid Fly machine idled 16 hours unnoticed. It wastes money silently and blocks remote work, so it ranks with the other start/hand-off strand bugs; it shares the echo-confirm 502 root with PAN-3560.

### PAN-6077 (rank 16)

Dependency PAN-5986 merged (#6074), so this security follow-up is now unblocked; rank kept at 16. Any agent token can read every pending request, and a tampered conversation row could redirect a delivered file.

### PAN-6087 (rank 16)

New substrate-improvement bug: the CLI archive verb has never worked and a retried handoff double-spawns agents in one worktree, so it sits with the other substrate reliability bugs at rank 16.

### PAN-6099 (rank 16)

New substrate safety bug seen in the PAN-5754 isolation test: a non-/tmp test OVERDECK_HOME without a socket override pinned HOME on the shared tmux server, the PAN-3673 class the earlier guard missed. Small, well-specified fix with a stated test, so it joins the high tier beside other substrate follow-ups.

### PAN-6111 (rank 16)

New substrate issue: one of two CI critical paths; ranked level with its companion PAN-6112 because neither saves wall time alone.

### PAN-6112 (rank 16)

New substrate issue: the other CI critical path; ranked level with PAN-6111, and it touches the same test-e2e job as PAN-4733.

### PAN-6114 (rank 16)

New substrate issue: second-largest source of cancelled PR CI runs and of deferred verifications; ranked just below the merge-main fix it pairs with.

### PAN-6123 (rank 16)

New issue: the isolation policy denies a path the browser host no longer uses, so isolated agents can read the real profile directory, which holds session cookies; the fix is a one-constant change with a test, so it ranks with the other small high-value substrate fixes.

### PAN-6125 (rank 16)

New issue from the PAN-6110 hotfix review: a symlink-following hook install and leftover transient git-dir placeholders can break host git, and item 2 is the open design question of PAN-6002, so this ranks just above it in the substrate band.

### PAN-6176 (rank 16)

New split from PAN-6174 (item 4). Substrate hardening that bounds spawn bursts the PAN-6151/6174 count reductions leave unbounded; not pipeline-blocking, so it sits with the other high-importance dashboard performance work at 16.

### PAN-6255 (rank 16)

New from the PAN-6231 audit: the sidecar holds the operator's model credentials and answers any origin, so a per-install key ranks with the high substrate security fixes.

### PAN-6256 (rank 16)

New from the PAN-6231 audit: a confirmed unauthenticated control surface, so it ranks with the other high substrate security fixes; a per-agent password is a small, well-scoped change.

### PAN-6257 (rank 16)

New from the PAN-6231 audit: same TOCTOU shape #6245 fixed for upload, with a known fix pattern, so it is small and ranks with the substrate security work.

### PAN-6282 (rank 16)

New this run. Isolated-token and auth hardening finding from the PAN-6231 second security pass; substrate label sets a high floor, so it ranks with the earlier audit follow-ups (PAN-6255..6258).

### PAN-6283 (rank 16)

New this run. Isolated-token and auth hardening finding from the PAN-6231 second security pass; substrate label sets a high floor, so it ranks with the earlier audit follow-ups (PAN-6255..6258).

### PAN-6284 (rank 16)

New this run. Isolated-token and auth hardening finding from the PAN-6231 second security pass; substrate label sets a high floor, so it ranks with the earlier audit follow-ups (PAN-6255..6258).

### PAN-6335 (rank 16)

New follow-up from #6314: the confirmation step is already live, and if Android blocks the gestureless external-scheme hand-off then native app sign-in is broken today, so it ranks with the top security follow-ups despite being a one-off verification.

### PAN-6543 (rank 16)

New follow-up on the just-merged multi-tenant ACL work; several Major findings touch access enforcement (member streams that outlive membership, connections left open when token persistence fails), so it ranks beside other merged-PR CodeRabbit follow-ups in the high tier. Each finding is either fixed or closed with a reason.

### PAN-5833 (rank 17)

New follow-up to PAN-5803, which merged before its CodeRabbit review was settled. Six findings are major correctness bugs in substrate recovery code (a stop during startup can block later Resume all runs, boot recovery can replace a newer Herdr incident, a vanishing pause-state file aborts the boot scan), so it ranks directly after its parent.

### PAN-5381 (rank 18)

New follow-up to in-pipeline PAN-5369 from the same main-thread CPU profile: about 40 call sites, several on poll paths, each pay (projects+1) synchronous realpath calls, so it is the next-largest cause of a frozen dashboard after the orphan scan. Small, verified in code, with a mechanical acceptance test, so it ranks directly after PAN-5369.

### PAN-5899 (rank 18)

New substrate-improvement follow-up from the review of PR #5861. Gap 1 means the /trigger route still refuses a follow-up PR that the request route accepts, so it ranks just behind PAN-5868 in the high tier despite its stated Low priority; each fix is small with named tests.

### PAN-5913 (rank 18)

New. MIN-1201 left an open merge attempt in its journal because the no-changes-only exit is refused by the lifecycle's merged-evidence check. The body leaves open what that exit should journal, so it needs that decision before work starts.

### PAN-6009 (rank 18)

New substrate follow-up to the just-merged PAN-5995; ranked high by the substrate label floor but below PAN-5995's old slot at 16 because the review states none of the three items blocks and git and the database stay consistent in every case. It sits beside PAN-6000, which touches the same UAT promote and reconciler code.

### PAN-6423 (rank 18)

New issue: the xBRIEF completion guard passes silently on reused item ids (seen on PAN-6404), a pipeline-integrity gap with a one-line fix scope, so it joins the high-importance pipeline-fix band at rank 18.


<!-- machine-readable; do not hand-edit below this line -->

```json
{
  "version": 1,
  "project": "overdeck",
  "generatedAt": "2026-12-15T17:35:10.702298Z",
  "model": "claude-opus-5-5",
  "pass": "incremental",
  "openCount": 844,
  "nodes": [
    {
      "issue": "PAN-6469",
      "rank": 1,
      "size": "S",
      "importance": "medium",
      "score": 60,
      "condition": "ok",
      "dependsOn": [],
      "why": "read_conversation MCP tool rejects the numeric /conv/<id>, and ignores limit without before (1M-char first read).",
      "rationale": "New in-pipeline issue with a live workspace and no prior rank, so it is pinned at rank 1; a contained MCP tool and route fix with reproduction and acceptance tests.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6505",
      "rank": 1,
      "size": "XL",
      "importance": "medium",
      "score": 58,
      "condition": "ok",
      "dependsOn": [],
      "why": "Epic container for the AI software factory (18 children, order book in drain). PRD not linked yet; held for release checkpoint.",
      "rationale": "New in-pipeline epic with a live workspace, so it is pinned at rank 1 beside PAN-6469 as the prior run did for in-pipeline work; it is a container scored by its 18 medium-impact P3 children, never picked itself. Its body defers the design and child PRDs to later, so it is needs-refinement until they are linked, and its campaign order book is in drain posture until the stable npm release checkpoint.",
      "gate": "auto",
      "planning": "auto",
      "isEpic": true
    },
    {
      "issue": "PAN-6599",
      "rank": 1,
      "size": "S",
      "importance": "medium",
      "score": 62,
      "condition": "ok",
      "dependsOn": [],
      "why": "Lane launches and trigger deliveries still refuse on CPU pressure; warn instead. Operator approved 2026-12-15.",
      "rationale": "New in-pipeline issue with no prior rank, so it is pinned at rank 1; a small, precisely located removal of two gates that refuse requested work.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6600",
      "rank": 1,
      "size": "M",
      "importance": "medium",
      "score": 52,
      "condition": "ok",
      "dependsOn": [],
      "why": "Restore the draggable split in the left column so Conversations can grow and Issues stay reachable. Operator request.",
      "rationale": "New in-pipeline issue with no prior rank, so it is pinned at rank 1; it restores a control the operator lost in PAN-5293.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6606",
      "rank": 1,
      "size": "M",
      "importance": "critical",
      "score": 86,
      "condition": "ok",
      "dependsOn": [],
      "why": "Statusline fetches the usage endpoint per render with no lock or backoff, keeping the account 429ed; render from stdin rate_limits.",
      "rationale": "New and in pipeline (planning), so pinned at rank 1: the statusline flood keeps the whole account rate-limited, every agent's usage view fails, and the interim marker vanishes on a dashboard restart.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5566",
      "rank": 7,
      "size": "M",
      "importance": "high",
      "score": 72,
      "condition": "ok",
      "dependsOn": [],
      "why": "UI/help text says Auto blocks destructive calls but the hook approves all; repo .pan.yaml can set bypass mode.",
      "rationale": "New bug: operators choose Auto believing it gates destructive calls, and a project .pan.yaml can switch agents to bypass/full-access. Item 6 needs a decision (strip the keys or document); the text fixes are mechanical.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6131",
      "rank": 8,
      "size": "M",
      "importance": "critical",
      "score": 84,
      "condition": "ok",
      "dependsOn": [],
      "why": "Isolated agents cannot git push over SSH (key and agent socket hidden); every SSH-remote project, incl. all MYN repos, cannot deliver.",
      "rationale": "New substrate issue ranked in the critical tier: since agent isolation went live, work agents on SSH remotes cannot push, which stops the pipeline for every MYN repo; the body gives a clear forwarded-push fix and acceptance tests.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6133",
      "rank": 8,
      "size": "S",
      "importance": "critical",
      "score": 70,
      "condition": "needs-refinement",
      "dependsOn": [],
      "why": "PAN-6134 (#6191) now sets feature upstreams at creation and before launch; likely fixed. Verify on a sandboxed agent, then close.",
      "rationale": "Rank held but condition set to needs-refinement and score lowered: PAN-6134 merged as #6191 on 2026-12-06 and implements this issue's first proposed fix (host-side upstream at workspace creation plus pre-launch repair), so the remaining work is to confirm a sandboxed agent can close items and then close this issue.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6476",
      "rank": 9,
      "size": "M",
      "importance": "critical",
      "score": 78,
      "condition": "ok",
      "dependsOn": [],
      "why": "Hung tmux/ps/inotify leaf reads pin health single-flights; after PAN-6177's 120s fallback ages out, starts get 503. Add leaf timeouts.",
      "rationale": "Its prerequisite PAN-6177 merged (PR #6489, phase and whole-collection bounds), so the leaf-read timeouts here are now the remaining work for a spawn gate that cannot hang; rank 9 kept, dependency dropped.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6497",
      "rank": 9,
      "size": "S",
      "importance": "high",
      "score": 76,
      "condition": "ok",
      "dependsOn": [],
      "why": "Vitest worker console-RPC teardown error fails PR test shards after all tests pass; third stray source since #3815/#3669.",
      "rationale": "New CI flake that turns green PR test shards red, which bounces PRs back as verification feedback and slows every merge; it takes rank 9, freed by the closed PAN-6482, because a reliable CI suite is pipeline substrate and the fix is a scoped scaffolding change with clear acceptance.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6527",
      "rank": 9,
      "size": "S",
      "importance": "critical",
      "score": 83,
      "condition": "ok",
      "dependsOn": [],
      "why": "Review request right after a push reads a stale GitHub head; stalled PAN-6512, PAN-6513 and PAN-630 (already-passed, tests-requeued).",
      "rationale": "Raised from rank 11 to 9: a third occurrence on PAN-630 (PR #6540) on 2026-12-14 shows the stale-head read also hits the tests-requeued branch of requestReviewGuarded, not only already-passed, so every fix pushed right after an approval can strand an in-flight campaign issue until the Flywheel re-requests about 12 minutes later. The fix stays small (compare against the pushed branch tip), so it ranks with the other critical pipeline-stall fixes.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6621",
      "rank": 9,
      "size": "XS",
      "importance": "critical",
      "score": 84,
      "condition": "ok",
      "dependsOn": [],
      "why": "Divider height assertion fails main CI by 0.04 px and delayed the release; add clamp-aware tolerance without changing product behavior.",
      "rationale": "New at rank 9 because a sub-pixel assertion failure on main delayed the release, making this small substrate repair a shipping blocker with no outstanding prerequisite.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3522",
      "rank": 10,
      "size": "S",
      "importance": "critical",
      "score": 86,
      "condition": "ok",
      "dependsOn": [],
      "why": "Supervisor watchdog restart-churns under CPU storm; recurred 2026-12-05 and delayed post-planning starts by up to 17.5 h.",
      "rationale": "Raised from rank 79 to 10 because a new comment records two more restart loops on 2026-12-05 that stalled post-planning start retries (one start slipped 17.5 hours) and lost a conflict repair, so it now blocks the pipeline like PAN-5987 and PAN-6177 beside it.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5625",
      "rank": 10,
      "size": "M",
      "importance": "critical",
      "score": 82,
      "condition": "ok",
      "dependsOn": [],
      "why": "Approved green PR for new standalone project BT-1 sits 'held'; train never batches and per-PR scheduler defers forever.",
      "rationale": "New bug with live evidence: the merge train and the per-PR auto-merge scheduler each defer to the other, so an approved, green PR in a new standalone GitHub project never merges. That blocks the pipeline's final step for every newly registered project, so it ranks with the other merge-path blockers. A 2026-11-24 comment adds that a PR merged by hand outside the train never runs the post-merge lifecycle, leaving the issue stuck in review; scope grows but the rank holds.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5641",
      "rank": 10,
      "size": "M",
      "importance": "critical",
      "score": 80,
      "condition": "ok",
      "dependsOn": [],
      "why": "Polyrepo UAT batch promote and train board read one PR from the non-git root, so no MYN batch can land; walk member repos.",
      "rationale": "New since the prior run. It is the last step before a polyrepo batch can merge: in-pipeline PAN-5637 and PAN-5638 fix admission and verdicts, but promote eligibility and the board still read one PR from the non-git MYN root. The fix site and the reuse of memberReposForProject are named, so it is ok and ranks just behind its in-pipeline siblings. Dependencies PAN-5637, PAN-5638 closed, so they are dropped from dependsOn; the rank stays because it already reflects the unblocked work.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5819",
      "rank": 10,
      "size": "M",
      "importance": "critical",
      "score": 80,
      "condition": "ok",
      "dependsOn": [],
      "why": "GitLab blocked review verdict never reaches the work agent when the MR keeps an earlier approval; unapprove or read review_run_records.",
      "rationale": "New substrate-improvement issue observed live on MIN-1161: a blocked verdict on a GitLab MR approved in an earlier round never opens the feedback gate, so the work agent stalls until the Flywheel forwards it by hand. That wedges the review loop for every GitLab project, so it sits in the critical tier beside PAN-5815 (polyrepo merge door). PAN-5792 (approval refresher blind to GitLab MRs) is the closest related fix.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5864",
      "rank": 10,
      "size": "S",
      "importance": "critical",
      "score": 82,
      "condition": "ok",
      "dependsOn": [],
      "why": "Stack restore poll restarts stacks for planning panes, fighting idle-stop; ~12 GB of vite held while gates queue on memory.",
      "rationale": "New substrate issue: the restore poll treats planning panes as stack users, so idle-stop and restore fight while MemAvailable sits below the soft reserve and quality gates queue. It stalls the whole pipeline under memory pressure and has a precise root cause and fix, so it ranks with the other critical pipeline blockers. A 2026-12-02 workaround (docker stop of 13 frontends) freed 7 GB and unblocked the gate queue, confirming the cost; rank holds.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5987",
      "rank": 10,
      "size": "S",
      "importance": "critical",
      "score": 78,
      "condition": "ok",
      "dependsOn": [],
      "why": "Watchdog follow-ups from PAN-5974 review: exponential restart backoff, grace only after a real successor, count flapping refusals.",
      "rationale": "New substrate issue from the independent review of the merged PAN-5974 fix. A hung server is now retried every 5 minutes forever, a failed pan restart grants a false grace window, and a flapping server is treated as starved for 15 minutes; crash recovery of the dashboard depends on all three. It takes PAN-5974's slot in the critical tier and should absorb the two watchdog.ts findings of PAN-5988.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6579",
      "rank": 10,
      "size": "XS",
      "importance": "high",
      "score": 70,
      "condition": "ok",
      "dependsOn": [],
      "why": "oauth-service eviction test (51 real file-store writes) times out at 5 s on CI. Covered by PAN-6580; take alone only if 6580 stalls.",
      "rationale": "New flaky-test issue: a one-test fix (explicit timeout or seeded store) for a CI red that hit PR #6555; PAN-6580 lists the same test in its acceptance, so it ranks just after that root-cause issue to avoid duplicate work.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5926",
      "rank": 11,
      "size": "M",
      "importance": "critical",
      "score": 76,
      "condition": "ok",
      "dependsOn": [],
      "why": "UAT ready set drops a polyrepo feature whose pushed head is its reviewed head plus bookkeeping commits; it never joins a batch.",
      "rationale": "New, split out of PAN-5814, which fixes only the per-issue merge door. pinReadySetToReviewedHeads still demands an exact reviewed head, so any continue-file commit keeps an approved MYN feature out of every UAT batch until a new review. The fix reuses doorMergeChainRefusal, already on main, and needs a git runner in the ready-set deps. It ranks critical next to PAN-5814 because MYN ships only through the train.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6062",
      "rank": 11,
      "size": "M",
      "importance": "critical",
      "score": 76,
      "condition": "ok",
      "dependsOn": [],
      "why": "Undispatched-review recovery silently skips tails left by an interrupted review dispatch, stalling a review ~42 min with no log line.",
      "rationale": "New substrate-improvement issue split from in-pipeline PAN-5925; it fixes the earlier, silent half of the same post-restart review stall, so it ranks beside PAN-5925 at 11 as critical pipeline-recovery work.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6079",
      "rank": 11,
      "size": "M",
      "importance": "critical",
      "score": 78,
      "condition": "ok",
      "dependsOn": [],
      "why": "Committed hook bundle goes stale as two green PRs merge, failing every PR lint and stalling merges; build it automatically.",
      "rationale": "Rank kept; its dependency PAN-5879 closed when #6078 merged the stale cost-hook bundle fix and CI bundle check, so it is now unblocked.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6127",
      "rank": 11,
      "size": "S",
      "importance": "critical",
      "score": 76,
      "condition": "ok",
      "dependsOn": [],
      "why": "Close-out main-verify fallback walks --first-parent, misses green CI behind a merge commit on main, so pan close is refused.",
      "rationale": "New substrate-improvement bug seen live on PAN-6038: a merge commit on main hides the green run on its second parent, so close-out refuses a merged issue. Small, verified fix in dod-gate.ts; ranked beside PAN-5663, which fixes the same close-out check.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6338",
      "rank": 11,
      "size": "S",
      "importance": "critical",
      "score": 78,
      "condition": "ok",
      "dependsOn": [],
      "why": "Verification-stuck pause counts any 3 red CI runs, so an agent fixing a different failure each run is paused on an approved PR.",
      "rationale": "New pipeline-stall bug with a named cause in ci-failure-feedback.ts and clear acceptance tests; it idled an approved PR for 56 minutes twice, so it ranks with the other critical stall fixes.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6383",
      "rank": 11,
      "size": "S",
      "importance": "critical",
      "score": 78,
      "condition": "ok",
      "dependsOn": [],
      "why": "Single-repo merge door tells the work agent to git rebase and force-push, which the git guard refuses, so non-clean merges stall.",
      "rationale": "New issue. The merge door's non-CLEAN single-repo path sends rebase and --force-with-lease instructions that launcher-git-guard refuses, so every approved PR behind main stalls until someone intervenes. PAN-5815 already fixed the polyrepo twin by having the server merge the target itself, so the fix is a well-scoped port; it sits in the critical merge-stall tier beside PAN-6062 and PAN-6079.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4733",
      "rank": 12,
      "size": "M",
      "importance": "high",
      "score": 78,
      "condition": "ok",
      "dependsOn": [],
      "why": "Follow-up to closed PAN-4732: root-cause the title-bar spec, move 4 browser specs to a gating test-e2e lane, un-quarantine it.",
      "rationale": "Rank held: parent PAN-4732 (move heavy e2e out of the default shards) closed as completed on 2026-11-01, so this follow-up is now unblocked and next in line.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5967",
      "rank": 12,
      "size": "M",
      "importance": "high",
      "score": 76,
      "condition": "ok",
      "dependsOn": [],
      "why": "Out-of-band merges of Linear/GitLab issues are never detected, so MIN issues sit In Review forever with agents still running.",
      "rationale": "Rank kept; its dependency PAN-5964 (GitLab deleted-branch merge detection) merged, so it is now unblocked and pickable.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6341",
      "rank": 12,
      "size": "S",
      "importance": "high",
      "score": 74,
      "condition": "ok",
      "dependsOn": [],
      "why": "Add route-guard and hook-bundle rows to pan done contract gates so agents catch them locally, not after a red CI round.",
      "rationale": "New issue, ranked beside PAN-6338: four dashboard route guards and the committed hook-bundle check caught most browser-epic PRs only in CI, each costing a CI round toward the verification-stuck streak. It is a small table-driven change with clear acceptance criteria, and its hook-bundle row becomes moot once PAN-6079 removes the committed bundle.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6344",
      "rank": 12,
      "size": "M",
      "importance": "high",
      "score": 72,
      "condition": "ok",
      "dependsOn": [],
      "why": "No-loss matrix scanner skips nested route files; 24 live routes lack a matrix row. Recurse, add rows, widen the route gate row.",
      "rationale": "Its dependency PAN-6343 merged (#6345) and closed, so the http-route-lists gate row now exists on main and this issue is unblocked; rank held at 12 beside sibling PAN-6341.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4710",
      "rank": 13,
      "size": "S",
      "importance": "high",
      "score": 82,
      "condition": "ok",
      "dependsOn": [],
      "why": "Deferred plan hand-off retries omit the guardrail ack, so they're refused at 'agent count high' and give up silently; needs handoff",
      "rationale": "New issue, ranked into the rank-10 slot beside PAN-4554. When pan start --plan auto finishes planning while the pipeline is busy, the deferred hand-off retries without the agent_count_high/memory_tight acknowledgement the first attempt sends, so it is refused below the ceiling until the attempt cap gives up with no operator signal; PAN-4663 and PAN-4670 sat three hours without work agents. It is substrate work with a precise root cause and testable ACs, but it carries needs-handoff (TENET-10), so it lands through a supervised handoff, and a manual second pan start is a working fallback, so it ranks high rather than critical.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6346",
      "rank": 13,
      "size": "XS",
      "importance": "high",
      "score": 72,
      "condition": "ok",
      "dependsOn": [],
      "why": "Skill ends idle loops with phase=idle but the watchdog stands down only on phase=stopping, so it re-sends /pan-flywheel every 20 min.",
      "rationale": "New substrate bug: the Flywheel watchdog nudges an idle-stopped loop every 20 minutes forever, each nudge costing a full orient pass. The fix is a one-line skill text change plus a watchdog test and docs, so it ranks at 13 with the other small substrate-hardening fixes; needs-handoff because it touches the Flywheel loop.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4554",
      "rank": 14,
      "size": "S",
      "importance": "high",
      "score": 80,
      "condition": "ok",
      "dependsOn": [],
      "why": "pan start --plan auto finalizes planning but never spawns the work agent; re-test now that likely root cause PAN-5526 merged.",
      "rationale": "New issue, ranked into the open rank-7 slot beside PAN-4553. The paved road (pan start with auto-planning) promises the work agent starts after planning finalizes, but on mind-your-now seven issues reached planned with no work agent, so every auto-planned start silently stalls until an operator re-runs pan start. It ranks high rather than critical because a manual second pan start is a working fallback, and it may share a cause with the PAN-4553 workspace-setup abort that preceded it. A 2026-11-14 comment adds an overdeck instance (PAN-5232), so it is not polyrepo-only; rank and importance unchanged because a second pan start still works. PAN-5526 (its likely root cause) merged on 2026-11-18, so the first step is to re-test and close if fixed; rank unchanged.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5527",
      "rank": 14,
      "size": "M",
      "importance": "high",
      "score": 70,
      "condition": "needs-refinement",
      "dependsOn": [],
      "why": "Overlaps merged PAN-5526 (consent field, unread marker); unique part is resuming a promotion interrupted by a dashboard death.",
      "rationale": "Rank unchanged; PAN-5526 merged, so that dependency is removed and the remaining scope (resuming an interrupted promotion) can now be refined.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5529",
      "rank": 14,
      "size": "M",
      "importance": "high",
      "score": 74,
      "condition": "ok",
      "dependsOn": [],
      "why": "Auto-start hand-off still strands: orphaned consent claims, queued container starts lost on restart, read errors read as revoked.",
      "rationale": "Rank unchanged; PAN-5498 closed, so that dependency is removed.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5983",
      "rank": 14,
      "size": "M",
      "importance": "high",
      "score": 72,
      "condition": "ok",
      "dependsOn": [],
      "why": "Auto-start retry after a failed remote start is refused as 'already running' with no agent alive, then abandoned for good.",
      "rationale": "New bug: a stale start claim makes the post-planning hand-off retry stand down permanently, so planned issues never start without a manual pan start. It belongs with the PAN-5529/PAN-4710 auto-start hand-off cluster at rank 14 because it strands pipeline pickup.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5994",
      "rank": 14,
      "size": "S",
      "importance": "high",
      "score": 72,
      "condition": "ok",
      "dependsOn": [],
      "why": "Deleted-branch MR lookup can count an older merged MR on the same branch name; require reviewed head as ancestor of merged head.",
      "rationale": "New substrate follow-up from the #5991 review (PAN-5964/PAN-5963, merged): a false merge match can close an issue wrongly, so it ranks with the other high merge-verification follow-ups at 14; AC is two concrete tests.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6006",
      "rank": 14,
      "size": "M",
      "importance": "high",
      "score": 68,
      "condition": "ok",
      "dependsOn": [],
      "why": "Reaper keep rules: see stash merge commits, hash-check edited Overdeck-written files, inspect .devcontainer, find ignored nested clones.",
      "rationale": "Its dependency PAN-5990 merged (PR #6005) and closed, so it is now unblocked and takes rank 14 as the remaining reaper data-loss follow-up.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6135",
      "rank": 14,
      "size": "M",
      "importance": "high",
      "score": 70,
      "condition": "ok",
      "dependsOn": [],
      "why": "Retried polyrepo workspace creation skips root .gitignore/dev; planning then leaves an empty root git repo that blocks start and pan done.",
      "rationale": "New pipeline bug for polyrepo projects (seen on MIN-1211): a half-made workspace is not completed on retry and planning completion leaves a zero-commit root repo, so the work agent cannot start or finish; a manual workaround exists, so it ranks high rather than critical.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4547",
      "rank": 15,
      "size": "M",
      "importance": "high",
      "score": 80,
      "condition": "ok",
      "dependsOn": [],
      "why": "Restore automatic close-out for verifying-on-main issues whose DoD fully passes; close_out.auto inert since PAN-3917",
      "rationale": "Operator decision 2026-10-04 after the Flywheel closed 19 deployed issues by hand. With false DoD refusals fixed by PAN-4543, auto close-out only needs a patrol on the existing verify-on-main path and live settings. High because unclosed issues distort every pipeline view.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5791",
      "rank": 15,
      "size": "M",
      "importance": "high",
      "score": 74,
      "condition": "ok",
      "dependsOn": [],
      "why": "GitHub twin of PAN-5789: auto-merge scheduler and 7 other PR listings run gh at the polyrepo wrapper root; botland never schedules.",
      "rationale": "New substrate issue ranked just behind its prerequisite: it routes eight GitHub PR listings through the polyrepo-aware helper that PAN-5789 adds, and until then the auto-merge scheduler schedules nothing for botland. Prerequisite PAN-5789 merged (PR #5793) on 2026-12-01, so this is now unblocked; rank holds.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5794",
      "rank": 15,
      "size": "XS",
      "importance": "high",
      "score": 72,
      "condition": "ok",
      "dependsOn": [],
      "why": "CodeRabbit Major on merged PR #5793: approval refresher still cannot refresh polyrepo member PRs, the gap PAN-5789 meant to close.",
      "rationale": "New CodeRabbit follow-up with one Major finding in project-pr-listing.ts: the approval refresher cannot refresh member PRs, so polyrepo approvals stay blind; ranked beside the comparable PAN-5787 follow-up. Prerequisite PAN-5789 merged (PR #5793) on 2026-12-01, so this is now unblocked; rank holds.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5824",
      "rank": 15,
      "size": "L",
      "importance": "high",
      "score": 74,
      "condition": "ok",
      "dependsOn": [],
      "why": "GitLab free-plan 100/min limit exhausted by MR polling; merge door fails on HTTP 429. Measure, share cache, back off on Retry-After.",
      "rationale": "New substrate issue: unshared glab polling exhausts the GitLab rate limit and the merge door refuses on 429. Each 429 clears within a minute, so it ranks with the high-tier merge fixes at 15 beside PAN-5792 and PAN-5809 rather than the critical never-clearing stalls.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5863",
      "rank": 15,
      "size": "S",
      "importance": "high",
      "score": 74,
      "condition": "ok",
      "dependsOn": [],
      "why": "pan close refuses a merged polyrepo issue with no primary-repo MR; use the member-repo forge-merge evidence it already has.",
      "rationale": "New substrate issue: close-out for polyrepo issues reads one primary-repo PR, so a fully merged MYN issue with no FE change cannot close. The fix is local to dod-post-merge-row.ts and reuses existing evidence, so it sits in the high tier beside the other polyrepo merge-door fixes.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5868",
      "rank": 15,
      "size": "S",
      "importance": "high",
      "score": 70,
      "condition": "ok",
      "dependsOn": [],
      "why": "Follow-up PRs on a branch other than feature/<issue> still cannot be reviewed after #5861; make the convention explicit.",
      "rationale": "Rank unchanged; dependency PAN-5851 merged (#5861), so it is dropped from dependsOn and this issue is now unblocked.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5915",
      "rank": 15,
      "size": "S",
      "importance": "high",
      "score": 74,
      "condition": "ok",
      "dependsOn": [],
      "why": "Merge queue CI wait ends early on one failed forge read and drops the entry; treat read errors as still waiting.",
      "rationale": "Rank unchanged: its dependency PAN-5876 (merge queue CI wait, PR #5914) merged on 2026-12-03, so the edit target now exists on main and it is unblocked.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5916",
      "rank": 15,
      "size": "S",
      "importance": "high",
      "score": 72,
      "condition": "ok",
      "dependsOn": [],
      "why": "waitingQueues is a Set, so overlapping queue walks on one project clear each other's wait flag; count waits.",
      "rationale": "Rank unchanged: its dependency PAN-5876 (merge queue CI wait, PR #5914) merged on 2026-12-03, so the edit target now exists on main and it is unblocked.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5917",
      "rank": 15,
      "size": "S",
      "importance": "high",
      "score": 74,
      "condition": "ok",
      "dependsOn": [],
      "why": "triggerMerge can run the same issue twice when calls overlap; add a synchronous same-issue in-flight guard.",
      "rationale": "New. A pre-existing race in triggerMerge that PAN-5876's 15-minute CI wait widens: the queue walk, the Merge button and the auto-merge executor can each start one issue's merge. It touches merge-ops.ts only, so it does not have to wait for PAN-5876.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5999",
      "rank": 15,
      "size": "S",
      "importance": "high",
      "score": 74,
      "condition": "ok",
      "dependsOn": [],
      "why": "Close-out can't find a PR on another branch that closes the issue, so issues fixed in a sibling PR never finish close-out.",
      "rationale": "New substrate bug with a concrete fix and tests: two linked issues fixed in one PR leave the second stuck in close-out and its residue unreaped. Sits with the other close-out gaps (PAN-5863, PAN-4547).",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6113",
      "rank": 15,
      "size": "M",
      "importance": "high",
      "score": 76,
      "condition": "ok",
      "dependsOn": [],
      "why": "Verification's merge-main commit plus review push cancels in-flight PR CI (23 of 69 cancellations); merge only when needed.",
      "rationale": "New substrate issue: removes about 12 CI restarts a day and HEAD moves under verification, so it ranks with the high-impact pipeline-latency fixes.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6129",
      "rank": 15,
      "size": "M",
      "importance": "high",
      "score": 76,
      "condition": "ok",
      "dependsOn": [],
      "why": "Resumed agents reuse launch-time isolation policy; post-reboot reviewers still recreate .git/config.lock; security fixes miss them.",
      "rationale": "New substrate issue ranked with the high merge/pipeline fixes: resumed reviewers keep a stale sandbox that recreates a read-only config.lock in the primary git dir, and any isolation security fix such as PAN-6123 skips resumed agents until this lands.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6339",
      "rank": 15,
      "size": "S",
      "importance": "high",
      "score": 74,
      "condition": "ok",
      "dependsOn": [],
      "why": "PR watch reports checks passed before CI creates its jobs and counts cancelled runs as failed; watchers act at the wrong time.",
      "rationale": "New: toChecksState reads a partial rollup as green and CANCELLED as red, so Flywheel and agent watchers merge, celebrate or rework on false notices; cause and tests are specified, and the cancellation volume from PAN-6113 makes it frequent.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6464",
      "rank": 15,
      "size": "M",
      "importance": "high",
      "score": 74,
      "condition": "ok",
      "dependsOn": [],
      "why": "Advisory CodeRabbit feedback lands after approval, so every PR re-pushes and pays a second verify, review and CI cycle.",
      "rationale": "New substrate-improvement issue with measured evidence (three PRs on 2026-12-12 each lost 20-30 minutes to a second verify, review and CI round). Merging the CodeRabbit feedback into the review round removes a whole pipeline cycle per PR, so it sits in the same band as PAN-6114, which also cuts wasted CI restarts. It carries needs-handoff (TENET-10), so it goes through a supervised pan handoff, not autonomous pickup; the choice between the two designs is a planning decision, not missing scope.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4511",
      "rank": 16,
      "size": "S",
      "importance": "high",
      "score": 80,
      "condition": "ok",
      "dependsOn": [],
      "why": "pan spawn starts its worker pane with argv '--model <m>' and no harness binary, so foreman item workers never launch",
      "rationale": "pan spawn is the foreman's pane-only item worker, so parallel waves cannot run any item through it on either backend. The test suite never asserts argv, so it stayed green. Small fix with a clear expected behavior.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6000",
      "rank": 16,
      "size": "S",
      "importance": "high",
      "score": 70,
      "condition": "ok",
      "dependsOn": [],
      "why": "6 CodeRabbit findings (3 major) on merged PAN-5966 UAT fix: overlapping promotes, unresolved contributions, teardown lock waits.",
      "rationale": "New follow-up to the in-pipeline UAT train fix. Three Major findings are concurrency holes in UAT promote and teardown, so it ranks with PAN-5995 (UAT train follow-ups) rather than the low CodeRabbit tail.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6007",
      "rank": 16,
      "size": "S",
      "importance": "high",
      "score": 72,
      "condition": "ok",
      "dependsOn": [],
      "why": "pan done can push a half-rebased HEAD (fix in PR #5993); --ours keeps main's .pan copy in a rebase, dropping planning edits.",
      "rationale": "New substrate bug in the rebase helper that pan done runs: it can publish a mid-rebase HEAD and silently drop .pan planning edits on conflict, so it ranks with the other pipeline-integrity follow-ups at 16; bug 1 closes with PAN-5754's PR #5993, bug 2 is a small independent --theirs fix plus test.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6008",
      "rank": 16,
      "size": "S",
      "importance": "high",
      "score": 72,
      "condition": "ok",
      "dependsOn": [],
      "why": "Refused pan tell (open dialog) is never redelivered and its backup is named .delivered; handoff reports to the Flywheel were lost.",
      "rationale": "New substrate-improvement bug with a concrete incident: two handoff reports never reached the Flywheel because delivery was refused during a permission dialog and never retried. Lost agent-to-agent messages stall the pipeline silently, so it ranks with the other high delivery-reliability fixes; the fix sites are named and the acceptance tests are clear.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6012",
      "rank": 16,
      "size": "M",
      "importance": "high",
      "score": 72,
      "condition": "ok",
      "dependsOn": [],
      "why": "Remote Fly kickoff pasted but never submitted after echo-confirm 502; machine billed idle 16h. Confirm turn start, read remote liveness.",
      "rationale": "New bug found by the PAN-5960 smoke test: a failed kickoff counts as delivered and remote liveness reads the local backend, so a paid Fly machine idled 16 hours unnoticed. It wastes money silently and blocks remote work, so it ranks with the other start/hand-off strand bugs; it shares the echo-confirm 502 root with PAN-3560.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6077",
      "rank": 16,
      "size": "S",
      "importance": "high",
      "score": 72,
      "condition": "ok",
      "dependsOn": [],
      "why": "Security follow-up to PAN-5986: agent tokens can list every pending request; conversation delivery dir not bound to its id.",
      "rationale": "Dependency PAN-5986 merged (#6074), so this security follow-up is now unblocked; rank kept at 16. Any agent token can read every pending request, and a tampered conversation row could redirect a delivered file.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6087",
      "rank": 16,
      "size": "S",
      "importance": "high",
      "score": 72,
      "condition": "ok",
      "dependsOn": [],
      "why": "pan conversations archive always fails 'Missing origin' (route ignores internal token); retried pan handoff spawns a duplicate session.",
      "rationale": "New substrate-improvement bug: the CLI archive verb has never worked and a retried handoff double-spawns agents in one worktree, so it sits with the other substrate reliability bugs at rank 16.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6099",
      "rank": 16,
      "size": "S",
      "importance": "high",
      "score": 72,
      "condition": "ok",
      "dependsOn": [],
      "why": "Peer dashboard with own OVERDECK_HOME reuses shared 'overdeck' tmux socket and rewrites its global HOME; agents could get wrong home",
      "rationale": "New substrate safety bug seen in the PAN-5754 isolation test: a non-/tmp test OVERDECK_HOME without a socket override pinned HOME on the shared tmux server, the PAN-3673 class the earlier guard missed. Small, well-specified fix with a stated test, so it joins the high tier beside other substrate follow-ups.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6111",
      "rank": 16,
      "size": "S",
      "importance": "high",
      "score": 72,
      "condition": "ok",
      "dependsOn": [],
      "why": "CI: move typecheck out of build so bare-host-linux starts ~2.6 min earlier; saves ~3 min per run only together with PAN-6112.",
      "rationale": "New substrate issue: one of two CI critical paths; ranked level with its companion PAN-6112 because neither saves wall time alone.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6112",
      "rank": 16,
      "size": "M",
      "importance": "high",
      "score": 72,
      "condition": "ok",
      "dependsOn": [],
      "why": "CI: split test-e2e (12.4 min critical path) into parallel jobs with the frontend subset sharded x2; pairs with PAN-6111.",
      "rationale": "New substrate issue: the other CI critical path; ranked level with PAN-6111, and it touches the same test-e2e job as PAN-4733.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6114",
      "rank": 16,
      "size": "M",
      "importance": "high",
      "score": 72,
      "condition": "ok",
      "dependsOn": [],
      "why": "Bookkeeping-only .pan pushes restart PR CI and move HEAD under verification (19 of 69 cancellations); batch them, relax task done push rule.",
      "rationale": "New substrate issue: second-largest source of cancelled PR CI runs and of deferred verifications; ranked just below the merge-main fix it pairs with.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6123",
      "rank": 16,
      "size": "XS",
      "importance": "high",
      "score": 72,
      "condition": "ok",
      "dependsOn": [],
      "why": "Isolation read-deny names old browser-profiles path; real profiles dir (cookies) is readable by isolated agents. One-line fix + test.",
      "rationale": "New issue: the isolation policy denies a path the browser host no longer uses, so isolated agents can read the real profile directory, which holds session cookies; the fix is a one-constant change with a test, so it ranks with the other small high-value substrate fixes.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6125",
      "rank": 16,
      "size": "M",
      "importance": "high",
      "score": 70,
      "condition": "ok",
      "dependsOn": [],
      "why": "Follow-ups to closed PAN-6110: hook install follows symlinks, transient git-dir names leave placeholders (MERGE_HEAD). Overlaps PAN-6002.",
      "rationale": "New issue from the PAN-6110 hotfix review: a symlink-following hook install and leftover transient git-dir placeholders can break host git, and item 2 is the open design question of PAN-6002, so this ranks just above it in the substrate band.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6176",
      "rank": 16,
      "size": "M",
      "importance": "high",
      "score": 72,
      "condition": "ok",
      "dependsOn": [],
      "why": "Cap concurrent background child processes so spawn bursts queue instead of starving the event loop; critical spawns exempt.",
      "rationale": "New split from PAN-6174 (item 4). Substrate hardening that bounds spawn bursts the PAN-6151/6174 count reductions leave unbounded; not pipeline-blocking, so it sits with the other high-importance dashboard performance work at 16.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6255",
      "rank": 16,
      "size": "S",
      "importance": "high",
      "score": 72,
      "condition": "ok",
      "dependsOn": [],
      "why": "CLIProxy client key is a source constant and CORS is *, so a web page could reach the model OAuth sidecar; mint a per-install key.",
      "rationale": "New from the PAN-6231 audit: the sidecar holds the operator's model credentials and answers any origin, so a per-install key ranks with the high substrate security fixes.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6256",
      "rank": 16,
      "size": "S",
      "importance": "high",
      "score": 72,
      "condition": "ok",
      "dependsOn": [],
      "why": "OpenCode ACP control server on loopback has no password or Host check; any local page or agent can list and create sessions.",
      "rationale": "New from the PAN-6231 audit: a confirmed unauthenticated control surface, so it ranks with the other high substrate security fixes; a per-agent password is a small, well-scoped change.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6257",
      "rank": 16,
      "size": "S",
      "importance": "high",
      "score": 70,
      "condition": "ok",
      "dependsOn": [],
      "why": "File-chooser staging and drop routes still check a path then read it (symlink race); apply the #6245 open-handle fix to both.",
      "rationale": "New from the PAN-6231 audit: same TOCTOU shape #6245 fixed for upload, with a known fix pattern, so it is small and ranks with the substrate security work.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6282",
      "rank": 16,
      "size": "M",
      "importance": "high",
      "score": 74,
      "condition": "ok",
      "dependsOn": [],
      "why": "Isolated agent token reads any conversation (messages, diffs, streams); fence conversation reads to the agent's own issue.",
      "rationale": "New this run. Isolated-token and auth hardening finding from the PAN-6231 second security pass; substrate label sets a high floor, so it ranks with the earlier audit follow-ups (PAN-6255..6258).",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6283",
      "rank": 16,
      "size": "M",
      "importance": "high",
      "score": 74,
      "condition": "ok",
      "dependsOn": [],
      "why": "MCP OAuth approval card binds nothing about the requester; one click gives a LAN caller an operate token. Require code entry.",
      "rationale": "New this run. Isolated-token and auth hardening finding from the PAN-6231 second security pass; substrate label sets a high floor, so it ranks with the earlier audit follow-ups (PAN-6255..6258).",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6284",
      "rank": 16,
      "size": "S",
      "importance": "high",
      "score": 72,
      "condition": "ok",
      "dependsOn": [],
      "why": "Isolated agent can commit .claude/settings.json into a forwarded --cwd subdir; deny **/.claude writes, no pre-trust of subdirs.",
      "rationale": "New this run. Isolated-token and auth hardening finding from the PAN-6231 second security pass; substrate label sets a high floor, so it ranks with the earlier audit follow-ups (PAN-6255..6258).",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6335",
      "rank": 16,
      "size": "S",
      "importance": "high",
      "score": 70,
      "condition": "ok",
      "dependsOn": [],
      "why": "Prod sign-in confirm page hands off to the native app by meta-refresh; Android Custom Tabs may block it. Verify on a device now.",
      "rationale": "New follow-up from #6314: the confirmation step is already live, and if Android blocks the gestureless external-scheme hand-off then native app sign-in is broken today, so it ranks with the top security follow-ups despite being a one-off verification.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6543",
      "rank": 16,
      "size": "M",
      "importance": "high",
      "score": 70,
      "condition": "ok",
      "dependsOn": [],
      "why": "15 unsettled CodeRabbit findings on merged PAN-630 ACLs, several Major (stale member streams, unchecked stop result).",
      "rationale": "New follow-up on the just-merged multi-tenant ACL work; several Major findings touch access enforcement (member streams that outlive membership, connections left open when token persistence fails), so it ranks beside other merged-PR CodeRabbit follow-ups in the high tier. Each finding is either fixed or closed with a reason.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5833",
      "rank": 17,
      "size": "M",
      "importance": "high",
      "score": 68,
      "condition": "ok",
      "dependsOn": [],
      "why": "18 unsettled CodeRabbit findings (6 major) on the merged boot resume dialog: stop-during-startup block, incident overwrite.",
      "rationale": "New follow-up to PAN-5803, which merged before its CodeRabbit review was settled. Six findings are major correctness bugs in substrate recovery code (a stop during startup can block later Resume all runs, boot recovery can replace a newer Herdr incident, a vanishing pause-state file aborts the boot scan), so it ranks directly after its parent.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5381",
      "rank": 18,
      "size": "S",
      "importance": "high",
      "score": 76,
      "condition": "ok",
      "dependsOn": [],
      "why": "Dashboard main thread: findProjectByPath runs realpathSync on every project root per call (10.8% of profile); cache roots once.",
      "rationale": "New follow-up to in-pipeline PAN-5369 from the same main-thread CPU profile: about 40 call sites, several on poll paths, each pay (projects+1) synchronous realpath calls, so it is the next-largest cause of a frozen dashboard after the orphan scan. Small, verified in code, with a mechanical acceptance test, so it ranks directly after PAN-5369.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5899",
      "rank": 18,
      "size": "S",
      "importance": "high",
      "score": 62,
      "condition": "ok",
      "dependsOn": [],
      "why": "Merged-PR guard gaps after #5861: /trigger route still refuses follow-ups, ancestor heads count as follow-ups, journal prefix.",
      "rationale": "New substrate-improvement follow-up from the review of PR #5861. Gap 1 means the /trigger route still refuses a follow-up PR that the request route accepts, so it ranks just behind PAN-5868 in the high tier despite its stated Low priority; each fix is small with named tests.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5913",
      "rank": 18,
      "size": "S",
      "importance": "high",
      "score": 66,
      "condition": "needs-refinement",
      "dependsOn": [],
      "why": "Polyrepo merge run that finds no changed repos ends with no merge.completed or merge.failed; journal outcome undecided.",
      "rationale": "New. MIN-1201 left an open merge attempt in its journal because the no-changes-only exit is refused by the lifecycle's merged-evidence check. The body leaves open what that exit should journal, so it needs that decision before work starts.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6009",
      "rank": 18,
      "size": "S",
      "importance": "high",
      "score": 64,
      "condition": "ok",
      "dependsOn": [],
      "why": "UAT promote follow-ups from the #6003 review: abandon/resume race (re-check then 409), two untested guards, no-head batches.",
      "rationale": "New substrate follow-up to the just-merged PAN-5995; ranked high by the substrate label floor but below PAN-5995's old slot at 16 because the review states none of the three items blocks and git and the database stay consistent in every case. It sits beside PAN-6000, which touches the same UAT promote and reconciler code.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6423",
      "rank": 18,
      "size": "S",
      "importance": "high",
      "score": 66,
      "condition": "ok",
      "dependsOn": [],
      "why": "pan task done counts Item: trailers on main from other issues, so an item closes with no branch work; count origin/main..HEAD only.",
      "rationale": "New issue: the xBRIEF completion guard passes silently on reused item ids (seen on PAN-6404), a pipeline-integrity gap with a one-line fix scope, so it joins the high-importance pipeline-fix band at rank 18.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4544",
      "rank": 19,
      "size": "S",
      "importance": "high",
      "score": 78,
      "condition": "ok",
      "dependsOn": [],
      "why": "/api/costs/stream blocks the event loop ~1.6 s per poll with a sync scan of a 386 MB events.jsonl",
      "rationale": "Follow-up to PAN-4543, which fixed the summary route. The Pipeline view polls this route in the background, so every poll freezes all HTTP and WebSocket traffic for ~1.6 s and can fail DoD health probes. The async reader already exists, so the fix is small.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5969",
      "rank": 19,
      "size": "S",
      "importance": "high",
      "score": 72,
      "condition": "ok",
      "dependsOn": [],
      "why": "Hook heartbeats that time out stay buffered until the agent next fires a hook, so runtime state goes stale on a busy dashboard.",
      "rationale": "New substrate issue split out of PAN-5812: thousands of buffered heartbeats mean activity, waiting and model state are wrong exactly when the dashboard is loaded. Small, well-scoped fix with a measurable acceptance.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5971",
      "rank": 19,
      "size": "S",
      "importance": "high",
      "score": 70,
      "condition": "ok",
      "dependsOn": [],
      "why": "heartbeat-hook appends a sessions.json line per tool call (files up to 9 MB); dedupe while keeping the restart-recovery signal.",
      "rationale": "New substrate issue split out of PAN-5812: append-only index files grow without bound and every cold reader parses them whole. The fix must keep restart recovery and cost readers working, which the body spells out.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5972",
      "rank": 19,
      "size": "M",
      "importance": "high",
      "score": 70,
      "condition": "ok",
      "dependsOn": [],
      "why": "Dashboard still forks ~900 children a minute (checkpoint reconciliation, readBranchWithGit, listings, docker, du); target 150.",
      "rationale": "PAN-5812 closed 2026-12-04, so its census baseline is in place and this fork-volume follow-up is now unblocked; rank holds at 19.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6084",
      "rank": 19,
      "size": "S",
      "importance": "high",
      "score": 70,
      "condition": "ok",
      "dependsOn": [],
      "why": "GET /api/prerequisites probes bwrap/socat (sha256, up to 5x10s pkg-manager probes) per request even when isolation is unused.",
      "rationale": "Rank kept; its dependency PAN-6073 merged in PR #6081, so the prerequisites probe it optimizes now exists on main and the issue is unblocked.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6094",
      "rank": 19,
      "size": "M",
      "importance": "high",
      "score": 74,
      "condition": "ok",
      "dependsOn": [],
      "why": "Unpriced models record no cost event at all (~524k requests lost); record tokens with cost null + priced:false and re-price later",
      "rationale": "New substrate bug from the PAN-6086 transcript scan: a missing price silently drops the whole usage row from events.jsonl and cost_events, so usage is lost, not just unpriced. Recording a null-cost row and re-pricing in pan cost backfill closes the data-loss path; it ranks with the other cost-path fixes (PAN-4544) behind the in-pipeline PAN-6090 archive loader.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6115",
      "rank": 19,
      "size": "S",
      "importance": "high",
      "score": 70,
      "condition": "ok",
      "dependsOn": [],
      "why": "Verification installs twice; the redundant install gate waits for admission (p90 497 s when queued); drop it or skip admission.",
      "rationale": "New substrate issue: small change that removes an admission wait from about 17% of verifications.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6116",
      "rank": 19,
      "size": "S",
      "importance": "high",
      "score": 70,
      "condition": "ok",
      "dependsOn": [],
      "why": "Incremental tsc (per-worktree tsbuildinfo) for local typecheck lanes; reruns drop from ~128 s and free host CPU for agents.",
      "rationale": "New substrate issue: typecheck lanes are the largest local CPU and memory consumer, and reruns are common, so a small change has broad effect.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6128",
      "rank": 19,
      "size": "M",
      "importance": "high",
      "score": 70,
      "condition": "ok",
      "dependsOn": [],
      "why": "History load parses the whole transcript; 89 MB takes 11-26 s and the 20 s fetch fails. Read the window from the end, index offsets.",
      "rationale": "New substrate issue placed with the dashboard performance tier (PAN-4544, PAN-5970): large conversations show \"Couldn't load history\" under load, and the fix is self-contained with clear acceptance.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4551",
      "rank": 20,
      "size": "L",
      "importance": "high",
      "score": 74,
      "condition": "ok",
      "dependsOn": [],
      "why": "Upgrade all Effect packages from 4.0.0-beta.73 to stable 4.0.0; run after the verification bundle merges. TENET-10: supervised",
      "rationale": "Moves 705 importing files off a four-month-old beta onto the supported line, which is substrate hardening. PAN-4527, PAN-4531 and PAN-4540 closed on 2026-10-24, so it now waits only on PAN-4534 (in pipeline); rank holds at 14.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5970",
      "rank": 20,
      "size": "M",
      "importance": "high",
      "score": 68,
      "condition": "ok",
      "dependsOn": [],
      "why": "Conversation list builds re-read ~200 non-live rows each time; cache per-row reads so the first list after a reload is under 3 s.",
      "rationale": "New substrate issue split out of PAN-5812: the first conversation-list request after a reload waits 3-29 s on a busy host. Well-scoped caching with call-count tests.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6016",
      "rank": 20,
      "size": "S",
      "importance": "high",
      "score": 66,
      "condition": "ok",
      "dependsOn": [],
      "why": "Archive remote-lane stand-ins locally when the owner archives them, so the 2 s list refresh stops reading 23 hidden rows.",
      "rationale": "New substrate-improvement follow-up to merged PAN-5805; it is a self-contained list-refresh cost fix with clear tests, so it sits beside the related PAN-5970 list-rebuild cache work at the high tier.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6088",
      "rank": 20,
      "size": "M",
      "importance": "high",
      "score": 68,
      "condition": "ok",
      "dependsOn": [],
      "why": "Reaper follow-ups from #6085: overlapping passes after Cloister restart, reviewer dispatch on closed issue, error surfacing",
      "rationale": "New substrate-improvement follow-up to merged PAN-6066: a stop/start can run two reaper passes at once, and stalled-review recovery can dispatch reviewers on an issue being reaped. Six concrete items with file pointers; ranked with the other post-merge follow-ups.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6210",
      "rank": 20,
      "size": "S",
      "importance": "high",
      "score": 68,
      "condition": "ok",
      "dependsOn": [],
      "why": "8 CodeRabbit findings on merged PAN-6196: isolation Settings save can drop sibling agents values and shows values the launcher ignores.",
      "rationale": "New follow-up to the just-merged PAN-6196 isolation docs and Settings section. Three Major findings are real defects (a settings save that can drop sibling config values, a UI that reports merged values the launcher does not use, and a docs claim that does not hold for Codex), so it ranks with the other isolation hardening items rather than with routine CodeRabbit tails.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6258",
      "rank": 20,
      "size": "XS",
      "importance": "high",
      "score": 62,
      "condition": "ok",
      "dependsOn": [],
      "why": "Lane stop checks provenance on one name but acts on the conv-stripped name, so lane conv-foo could stop lane foo; low severity.",
      "rationale": "New from the PAN-6231 audit, rated low by the audit itself; the substrate label sets a high floor but it ranks after the medium findings, beside PAN-6231.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6285",
      "rank": 20,
      "size": "S",
      "importance": "high",
      "score": 64,
      "condition": "ok",
      "dependsOn": [],
      "why": "Fork PR named feature/<issue> drives the review pipeline and can become the stored PR; require head.repo equal the project repo.",
      "rationale": "New this run. Isolated-token and auth hardening finding from the PAN-6231 second security pass; substrate label sets a high floor, so it ranks with the earlier audit follow-ups (PAN-6255..6258).",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6286",
      "rank": 20,
      "size": "S",
      "importance": "high",
      "score": 64,
      "condition": "ok",
      "dependsOn": [],
      "why": "Agent message routes default sender to operator, bypassing the worker-pane guard and closing pan ask; derive sender from token.",
      "rationale": "New this run. Isolated-token and auth hardening finding from the PAN-6231 second security pass; substrate label sets a high floor, so it ranks with the earlier audit follow-ups (PAN-6255..6258).",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6287",
      "rank": 20,
      "size": "XS",
      "importance": "high",
      "score": 62,
      "condition": "ok",
      "dependsOn": [],
      "why": "Memory hook routes take project/workspace/issue from the body, letting an agent read or write another workspace's memory.",
      "rationale": "New this run. Isolated-token and auth hardening finding from the PAN-6231 second security pass; substrate label sets a high floor, so it ranks with the earlier audit follow-ups (PAN-6255..6258).",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6332",
      "rank": 20,
      "size": "S",
      "importance": "high",
      "score": 64,
      "condition": "ok",
      "dependsOn": [],
      "why": "Agent-driven browser tabs can open account.overdeck.ai and GitHub OAuth authorize pages; add navigation-policy deny rules.",
      "rationale": "New defence-in-depth follow-up from #6314: an agent-controlled tab acting in the sign-in or OAuth flow could act for the operator, so it ranks beside the other isolation fence fixes from PAN-6231.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6334",
      "rank": 20,
      "size": "S",
      "importance": "high",
      "score": 64,
      "condition": "ok",
      "dependsOn": [],
      "why": "resolveSignIn runs before the #6314 confirm step, so an abandoned sign-in still creates users rows; resolve only after confirm.",
      "rationale": "New follow-up from #6314: unconfirmed sign-ins leave lasting account state (and open-signup admission), a correctness and abuse gap that sits with the other PAN-6231 audit fixes at rank 20.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6504",
      "rank": 20,
      "size": "XS",
      "importance": "high",
      "score": 68,
      "condition": "ok",
      "dependsOn": [],
      "why": "Negative 'harness not installed' result is cached for the process life; spawns fail after install until dashboard restart.",
      "rationale": "New issue: a verified one-function fix in src/lib/harness-resolve.ts (cache only positive results) that unblocks non-Claude harness spawns after install without a restart; ranked with other small high-value spawn and substrate fixes.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6556",
      "rank": 20,
      "size": "M",
      "importance": "high",
      "score": 72,
      "condition": "ok",
      "dependsOn": [],
      "why": "Closed gauntlet runs leave ~100 Codex app-servers alive (~11 GiB RAM), starving other projects' test gates. Needs safe close-and-release.",
      "rationale": "New issue ranked with the other lane-lifecycle fixes (PAN-6258, PAN-6016) because leaked app-servers held about 11 GiB of RAM and squeezed quality-gate admission for every project; the body has clear acceptance checks and asks for supervised review.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6595",
      "rank": 20,
      "size": "M",
      "importance": "high",
      "score": 72,
      "condition": "ok",
      "dependsOn": [],
      "why": "Codex workers get an Anthropic model without --model, then hang as running with no report; with one, they cannot commit (.git read-only).",
      "rationale": "Rank is unchanged and the score rises slightly: the issue body is the same, but a new owner comment shows that passing --model is only a partial workaround, because a writable Codex worker still cannot commit while its sandbox keeps .git read-only. The main defect stands: an explicit harness is never checked against the role model, and a Codex turn that ends in an error sends no report, so the OKF-7 parent waited over 30 minutes.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6494",
      "rank": 21,
      "size": "S",
      "importance": "high",
      "score": 64,
      "condition": "ok",
      "dependsOn": [],
      "why": "8 CodeRabbit findings (2 Major) on merged PAN-6481 lanes memo fix: read failures cached as valid, stale builds eat the next deadline.",
      "rationale": "New follow-up on a critical substrate performance fix. Two Major findings could bring back stale or failed lanes reads, so it ranks with the other high CodeRabbit follow-ups on merged substrate work.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6499",
      "rank": 21,
      "size": "S",
      "importance": "high",
      "score": 60,
      "condition": "ok",
      "dependsOn": [],
      "why": "5 CodeRabbit findings on merged PAN-6461 PR #6498: hook records first-write cost keys against an unverified archive replacement.",
      "rationale": "New auto-filed follow-up to the PAN-6461 cost-archive fix, which merged before its CodeRabbit review settled. One Major finding (first-write keys recorded against an unverified replacement) can still drop or double-count cost events, so it sits beside its parent; the four Minor findings keep it small.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6502",
      "rank": 21,
      "size": "S",
      "importance": "high",
      "score": 60,
      "condition": "ok",
      "dependsOn": [],
      "why": "7 Minor CodeRabbit findings on merged PAN-6483 PR #6501: git-dir-fs fast-path fingerprint misses upstream/remote refs and inherited config.",
      "rationale": "New CodeRabbit follow-up on the merged PAN-6483 git-storm fix. Most findings concern the new git-dir-fs fast path, where a fingerprint that misses upstream or remote refs can serve stale branch data, so it sits with the other substrate follow-ups such as PAN-6494.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6539",
      "rank": 21,
      "size": "S",
      "importance": "high",
      "score": 62,
      "condition": "ok",
      "dependsOn": [],
      "why": "8 CodeRabbit findings (5 Major) on merged PAN-6514 merge gate: check not bound to merging artifact, bad values disable enforcement.",
      "rationale": "New follow-up to PAN-6514, whose PR #6537 merged with eight unsettled CodeRabbit findings; five are Major correctness gaps in the opt-in acceptance-evidence merge gate (the check is not bound to the artifact that merges, an unreadable newer receipt can restore an older pass, invalid-value formatting can disable enforcement, the policy is not resolved at the reviewed commit). The gate is opt-in so blast radius is limited, but a merge gate that can be silently bypassed undermines the verified-delivery campaign, so it ranks with other Major merge-path follow-ups such as PAN-6494.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4675",
      "rank": 22,
      "size": "S",
      "importance": "critical",
      "score": 84,
      "condition": "ok",
      "dependsOn": [],
      "why": "One transient gh label timeout aborts post-merge lifecycle; merge door replies Already merged, so the issue can never close.",
      "rationale": "New this pass. addLabel in merge-agent.ts uses Effect.promise, so one gh network timeout becomes a defect that skips pausing agents and stopping the stack, and the merge door then refuses re-runs with Already merged. PAN-4299 is stuck half-closed right now, and pan close refuses on DoD row 5. Substrate bug with clear AC, so it slots into the free rank 19 beside the other merge and close-out fixes; it overlaps PAN-3557 (label retry), and fixing either should consult the other.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4705",
      "rank": 23,
      "size": "S",
      "importance": "high",
      "score": 76,
      "condition": "ok",
      "dependsOn": [],
      "why": "quality-gate-admission test leaks a poller past afterEach rmSync; unhandled ENOENT fails unrelated PR CI shards.",
      "rationale": "New since the prior pass. A latent race in the PAN-4546 admission test fails whole CI shards with an unhandled ENOENT on PRs that never touch it (seen on #4703), costing verification attempts pipeline-wide. It sits beside PAN-4680, the sibling flake fix, because both keep CI verification honest; the fix is small and scoped to one test file or publishExclusive.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6093",
      "rank": 24,
      "size": "S",
      "importance": "high",
      "score": 64,
      "condition": "needs-refinement",
      "dependsOn": [],
      "why": "Agent tokens lack read:costs yet get cost fields on /ws/rpc and SSE; policy (allow vs redact) is undecided in the issue",
      "rationale": "New substrate scope-leak issue: the read:costs restriction is bypassed by cost fields on the event stream, and PAN-832 (#6092) adds another. The fix is small once the policy is chosen, but the issue leaves allow-vs-redact open, so it stays needs-refinement and sits just below the PAN-6077 token-scope follow-up.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6117",
      "rank": 24,
      "size": "XS",
      "importance": "high",
      "score": 64,
      "condition": "ok",
      "dependsOn": [],
      "why": "Quality-gate log mixes admission wait with run time; record waitMs and runMs separately so queue tuning can be measured.",
      "rationale": "New substrate issue: tiny observability change that makes admission-queue cost measurable for PAN-6115 and PAN-6116 follow-up tuning.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6205",
      "rank": 24,
      "size": "S",
      "importance": "high",
      "score": 68,
      "condition": "ok",
      "dependsOn": [],
      "why": "GPT/Kimi Claude Code cost events lack requestId and dedup on source_file: 1 event kept per transcript, 2,001 undercounted.",
      "rationale": "New issue. Spend for every non-Anthropic Claude Code transcript collapses to one event, so cost totals and the PAN-6086 public report undercount; it sits beside PAN-6094 (unpriced usage dropped) at the same data-loss severity, with a clear per-entry synthetic key fix.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6301",
      "rank": 24,
      "size": "S",
      "importance": "high",
      "score": 62,
      "condition": "ok",
      "dependsOn": [],
      "why": "Invert the isolated-token /ws/rpc method restriction to default-deny, matching the HTTP fence, so new RPCs start closed.",
      "rationale": "New PAN-6231 follow-up with a substrate label, so the high floor applies. It is explicitly non-blocking and isolation is off by default, so it sits in the small-hardening band at 24 rather than beside the audit findings at 20.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6302",
      "rank": 24,
      "size": "XS",
      "importance": "high",
      "score": 60,
      "condition": "ok",
      "dependsOn": [],
      "why": "Pin ORDER_GET_PATH in the isolated-agent fence to the exact order-book read routes so a new /api/orders/<word> GET is not opened.",
      "rationale": "New PAN-6231 follow-up with a substrate label; a one-pattern tightening that is non-blocking, so it joins the small-hardening band at 24.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6561",
      "rank": 25,
      "size": "XS",
      "importance": "high",
      "score": 62,
      "condition": "ok",
      "dependsOn": [],
      "why": "Flaky admission test misses its 4 s real-time drive budget under load; reddens unrelated PRs' CI shards. Small budget/fake-time fix.",
      "rationale": "New issue. A flaky CI test fails unrelated PRs (seen on #6555 shard 2/4), which stalls the merge pipeline, so it ranks with the other quality-gate-admission test hardening (PAN-4705) near the top; the fix is a small change to the drive budget or to fake-time-only admission in one test file.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6586",
      "rank": 25,
      "size": "M",
      "importance": "high",
      "score": 64,
      "condition": "ok",
      "dependsOn": [],
      "why": "Convert 17 sleep-then-assert waits in 12 test files to eventually()/fake timers; each is a CI flake. Needs PAN-6580 helper.",
      "rationale": "Rank unchanged; its dependency PAN-6580 merged (PR #6590) on 2026-12-14, so the dependsOn link was removed. New follow-up of PAN-6580. Sleep-then-assert waits pass only when the sleep is long enough, so they are the direct cause of the CI flakes that redden unrelated PRs; ranked beside PAN-6561, the same flake class. Needs the eventually() helper and wall-clock ratchet PAN-6580 adds.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6587",
      "rank": 25,
      "size": "M",
      "importance": "high",
      "score": 62,
      "condition": "ok",
      "dependsOn": [],
      "why": "Move 13 elapsed-time assertions (11 files) out of the 5 s unit run or onto fake time; flake source. Needs PAN-6580 ratchet.",
      "rationale": "Rank unchanged; its dependency PAN-6580 merged (PR #6590) on 2026-12-14, so the dependsOn link was removed. New follow-up of PAN-6580. Assertions on real elapsed time fail under shard load, so they share the flake class of PAN-6561; ranked beside it. Needs the wall-clock lint baseline PAN-6580 adds.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4555",
      "rank": 26,
      "size": "XS",
      "importance": "medium",
      "score": 70,
      "condition": "ok",
      "dependsOn": [],
      "why": "Date gate passed 2026-12-01: raise gemini-4-argon and gemini-4-carbon pricing rows to list rates; costs read at half today.",
      "rationale": "Promoted from the tail because its date gate (start on or after 2026-12-01) has now passed. Until the pricing rows change, cost tracking reports Gemini 4 Argon usage at half its real cost, and the body lists the exact rows and values, so this is an XS, ready change.",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-4572",
      "rank": 26,
      "size": "M",
      "importance": "medium",
      "score": 58,
      "condition": "ok",
      "dependsOn": [],
      "why": "Residual re-render offenders PAN-4560 profiled but left: unmemoized deck rows, App 5 s poll, clock/selector identity bugs.",
      "rationale": "PAN-4560 merged (closed completed 2026-10-20), so this follow-up is now unblocked; rank held at 19 near the top tier because its offenders are already measured and file-referenced.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6340",
      "rank": 26,
      "size": "S",
      "importance": "medium",
      "score": 58,
      "condition": "ok",
      "dependsOn": [],
      "why": "Superseded review runs leave a review.md with a Verdict line the journal never recorded; mark superseded runs and stamp verdicts.",
      "rationale": "New: misleading review artifacts caused no bad merge, but readers and tools misread them as approvals; small, well-specified fix, so medium priority among pipeline hygiene items.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5962",
      "rank": 27,
      "size": "S",
      "importance": "medium",
      "score": 58,
      "condition": "ok",
      "dependsOn": [],
      "why": "vault-service: a cycle that resumes after stopVaultService recreates and starts a sync loop, which later runs beside the new one.",
      "rationale": "New, reproduced race found while planning PAN-5953: a leaked loop runs duplicate vault syncs after a restart. Small fix with a ready regression test, but no label and limited blast radius, so medium.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6623",
      "rank": 27,
      "size": "S",
      "importance": "medium",
      "score": 60,
      "condition": "ok",
      "dependsOn": [
        "PAN-6621"
      ],
      "why": "PAN-6621 excluded the left-column divider spec from CI; fix its geometry/pointer flakes over 40 runs and remove the exclusion marker.",
      "rationale": "New: restores e2e coverage that PAN-6621 temporarily dropped to unblock release 0.96.5; ranked with other CI-test repairs, after PAN-6621 lands.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4217",
      "rank": 28,
      "size": "S",
      "importance": "critical",
      "score": 87,
      "condition": "ok",
      "dependsOn": [],
      "why": "vbrief-ac gate reads AC statuses nothing writes; plans with nested ACs fail verification and pan done with no verb to clear it",
      "rationale": "New bug discovered on PAN-4199. The vbrief-ac verification gate and the pan done preflight both count acceptance-criterion sub-items, but updateSubItemStatus has no production caller and the feedback names a nonexistent 'pan task close' verb, so every plan with nested ACs fails verification until an agent hand-writes a script. It blocks the pipeline's verification step directly, so it ranks critical in the free slot right after the other in-pipeline pickup blockers.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4708",
      "rank": 30,
      "size": "M",
      "importance": "high",
      "score": 74,
      "condition": "needs-refinement",
      "dependsOn": [],
      "why": "docs.json nav is a hot file: concurrent docs PRs conflict, each costing a merge-main and re-review. Pick a fix option first.",
      "rationale": "New substrate-improvement issue, the second hot-file conflict source after in-pipeline PAN-4697; on 2026-11-01 it forced merge-main cycles and fresh head reviews on three PRs. It takes the free rank 27 beside its sibling so no other node moves, and it stays needs-refinement because the body asks for a decision among three fixes (frontmatter-generated nav, per-group fragments, JSON merge driver) before work starts.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6124",
      "rank": 30,
      "size": "M",
      "importance": "high",
      "score": 60,
      "condition": "ok",
      "dependsOn": [],
      "why": "Low-severity browser-stream follow-ups after PAN-6038: prompt focus, unbounded input, viewer caps. Item 6 must land before P6 agent access.",
      "rationale": "New issue: the findings are low severity while /ws/browser stays admin-only, but item 6 is a precondition for PAN-6042 (agent browser control), so it ranks in the substrate band below the pipeline-blocking fixes.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6288",
      "rank": 30,
      "size": "M",
      "importance": "high",
      "score": 52,
      "condition": "ok",
      "dependsOn": [],
      "why": "Grouped low-severity hardening: side-effecting GET, usage fan-out as operator, guard path normalising, viewer cookie SameSite.",
      "rationale": "New this run. Isolated-token and auth hardening finding from the PAN-6231 second security pass; substrate label sets a high floor, so it ranks with the earlier audit follow-ups (PAN-6255..6258).",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6303",
      "rank": 30,
      "size": "S",
      "importance": "high",
      "score": 52,
      "condition": "ok",
      "dependsOn": [],
      "why": "Order-book read tools pass ?project=, so an agent can read any project's order books; scope to the caller or document it.",
      "rationale": "New PAN-6231 follow-up with a substrate label. The body rates it low risk (sequencing metadata only) and allows documenting it as intended, so it sits with the other minor hardening at 30.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6333",
      "rank": 30,
      "size": "XS",
      "importance": "medium",
      "score": 48,
      "condition": "ok",
      "dependsOn": [],
      "why": "Pin that the sign-in confirm endpoint rejects a request with no Origin header; behavior is correct today, only the test is missing.",
      "rationale": "New test-only follow-up from #6314: the behavior already holds, so it is a cheap regression guard ranked below the functional audit fixes.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3050",
      "rank": 32,
      "size": "S",
      "importance": "high",
      "score": 78,
      "condition": "ok",
      "dependsOn": [],
      "why": "Reaper's full-stack tier never fires for any project: it JSON-parses Docker's label string, so compose project is always undefined.",
      "rationale": "Raised from 205: a 2026-11-23 comment found the 2h full-stack reap tier inert for every project (labels mis-parsed), feeding today's gate-queue memory starvation (PAN-5621). Fix is small but turns on stopping postgres/redis, so it needs its own review.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3566",
      "rank": 32,
      "size": "XS",
      "importance": "critical",
      "score": 92,
      "condition": "ok",
      "dependsOn": [],
      "why": "Test-role launcher execs claude with no user prompt, so the role boots an idle REPL — the deterministic producer of zombie test agents.",
      "rationale": "New this pass and the highest-leverage fix in the batch: the test-role launcher's final exec has no -p, no positional prompt and no piped stdin, so the role boots an interactive REPL and never takes a turn. That single missing argument is the deterministic producer of the zombie test agents tracked in PAN-2706, PAN-3563 and PAN-3274 — three separate hardening issues chasing one root cause. Reproduced across eight session IDs, so there is no diagnosis left to do.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5537",
      "rank": 32,
      "size": "M",
      "importance": "high",
      "score": 78,
      "condition": "ok",
      "dependsOn": [],
      "why": "Nothing emits review.approved, so the test role and browser UAT never run after review approval; re-emit it or retire the step.",
      "rationale": "New pipeline bug found while planning PAN-5468: the review.approved event has no producer, so the reactive test-role dispatch is dead and the failed-UAT merge block can never fire. CI tests still gate merge, so it is high rather than critical. It sits beside PAN-3566 (test-role launcher boots an idle REPL), since both must be fixed before the test role does anything; the plan agent picks between re-emitting the event and retiring the step.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6064",
      "rank": 33,
      "size": "S",
      "importance": "high",
      "score": 60,
      "condition": "ok",
      "dependsOn": [],
      "why": "Browser host (merged #6061): orphan-Chromium cleanup kills by args substring and the host lock is not atomic.",
      "rationale": "Raised from 106 to 33 because its dependency PAN-6037 merged (#6061): the unsafe process kill and non-atomic lock are now live on main, so this small substrate fix joins the other small substrate bugs.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6119",
      "rank": 33,
      "size": "S",
      "importance": "high",
      "score": 58,
      "condition": "ok",
      "dependsOn": [],
      "why": "PAN-6058 review follow-ups: idle-check vs restart race kills a starting turn; Codex login identity falls back to literal 'oauth'.",
      "rationale": "PAN-6058 merged (#6108), so its dependency is dropped and the follow-up is workable now; rank held at 33.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6120",
      "rank": 33,
      "size": "M",
      "importance": "high",
      "score": 60,
      "condition": "ok",
      "dependsOn": [],
      "why": "PAN-6057 follow-ups: Cancel scope, staggered resumes with PSI check, ACP 429 over-detection, deacon nudge overlap; S4 merged.",
      "rationale": "Rank held at 33; PAN-6057 merged (#6104, verifying on main), so its follow-ups no longer wait on it and are startable now.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3524",
      "rank": 35,
      "size": "M",
      "importance": "critical",
      "score": 90,
      "condition": "needs-refinement",
      "dependsOn": [],
      "why": "A server-owned --changed verification loop relaunches through deacon freeze, review abort, pause and operator stop; peaked at 78 workers.",
      "rationale": "Triage: verify the --changed verification-loop relaunch against deacon-lite's smaller suppression surface. Kept in the critical band: an unstoppable server-owned test loop is the worst kind of runaway.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4166",
      "rank": 36,
      "size": "S",
      "importance": "critical",
      "score": 84,
      "condition": "ok",
      "dependsOn": [],
      "why": "write-sequence replays every superseded sequence commit and dies on an old one, so the ranked order never reaches origin/main",
      "rationale": "New issue (2026-09-24), the only delta since the prior run. pushPlanArtifacts replays the whole local range through git merge-tree, so one superseded rendering of .pan/backlog/sequence.md aborts the push and origin keeps serving a stale ranked order that the Flywheel reads for pickup; the silent reset --keep refusal then adds another unpushed commit every run, so the failure compounds. Ranked 31 rather than into the vacated top slots: the acute incident was hand-repaired (main is level with origin, the identical untracked drafts removed), so the bug is latent until the next untracked-draft collision, and it ranks behind the actively-biting pipeline blockers at 19-30 while staying in the critical band because a stale sequence misdirects every Flywheel pickup. Root cause is verified in the body with a named file, a proposed fix, and three mechanical acceptance criteria.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3946",
      "rank": 38,
      "size": "S",
      "importance": "critical",
      "score": 84,
      "condition": "ok",
      "dependsOn": [],
      "why": "Review request treats an APPROVED review on an older commit as \"already passed\"; newer commits ride an old approval",
      "rationale": "Merge-safety bug seen on PR #3933: an approval on fd3334e6 satisfied the request for head ae9d82f0. Approval must count only when its commit_id is the current head; add --force as the explicit override.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5632",
      "rank": 38,
      "size": "S",
      "importance": "high",
      "score": 78,
      "condition": "ok",
      "dependsOn": [],
      "why": "Verification calls a target-branch merge with extra edits synced, so a pass is adopted for unverified edits; compare merge-tree.",
      "rationale": "New issue from CodeRabbit on PR #5631: classifyRepoHead trusts merge parents and ignores the tree, so the verification gate can adopt a pass for a head whose extra edits nothing verified. Small, well-specified fix with named tests; ranked beside PAN-3946, the same class of stale-verdict head-identity gap.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2954",
      "rank": 39,
      "size": "XS",
      "importance": "critical",
      "score": 90,
      "condition": "ok",
      "dependsOn": [],
      "why": "postMergeLifecycle refuses GitLab projects",
      "rationale": "Dependency cleared: PAN-2882 (the missing GitLab merged-MR oracle this blocked on) closed since the last pass, so postMergeLifecycle's GitLab refusal is now directly workable. Re-ranked up from 67 to sit with the other unblocked critical merge-path fixes.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6024",
      "rank": 40,
      "size": "S",
      "importance": "high",
      "score": 74,
      "condition": "ok",
      "dependsOn": [],
      "why": "pan conversations archive (and likely other CLI POSTs) fail 'Missing origin'; exempt internal-token requests. Cause verified.",
      "rationale": "New issue with a verified cause and named test: internal-token CLI requests fail the Origin check on up to 34 conversation routes, so CLI verbs break; ranked with other CLI-verb failures.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6571",
      "rank": 40,
      "size": "S",
      "importance": "high",
      "score": 72,
      "condition": "ok",
      "dependsOn": [],
      "why": "Backlog sequencer takes process.cwd() as project root, so a dashboard run from a workspace commits sequence.md to its feature branch.",
      "rationale": "New bug in pipeline machinery: plan-home resolution from cwd writes planning commits onto feature branches, so it ranks with other high-impact substrate fixes.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6023",
      "rank": 41,
      "size": "S",
      "importance": "high",
      "score": 76,
      "condition": "ok",
      "dependsOn": [],
      "why": "Fresh install: first Claude Code agent stalls on the first-run trust screen while the dashboard reports ready; prompt never lands.",
      "rationale": "New issue: the default harness wedges silently on a new user's first agent, so it ranks well above its Codex twin PAN-2416 and alongside the choice-menu freeze class.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6091",
      "rank": 41,
      "size": "M",
      "importance": "medium",
      "score": 62,
      "condition": "ok",
      "dependsOn": [],
      "why": "events.jsonl has 180,777 byte-identical duplicate rows (~$12.4k phantom); archive append is not idempotent across processes",
      "rationale": "PAN-6090 merged (#6100), so the dedup repair is unblocked; rank held at 41: make the archive append idempotent, then run the one-off repair.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6025",
      "rank": 42,
      "size": "S",
      "importance": "high",
      "score": 70,
      "condition": "ok",
      "dependsOn": [],
      "why": "Fresh install shows a red Linear 'API key not found' error because the built-in default sets trackers.primary to linear.",
      "rationale": "New issue: every fresh install shows a false red tracker error from a one-line default; small fix with large first-run impact, sibling of PAN-4629.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4240",
      "rank": 43,
      "size": "S",
      "importance": "critical",
      "score": 88,
      "condition": "ok",
      "dependsOn": [],
      "why": "Reaper rm -rf's workspaces of closed issues: unmerged polyrepo branches, and (Nov 4) untracked evidence after a merged MR.",
      "rationale": "A second incident on 2026-11-04 (MIN-1135) widened the bug: after a merged MR the reaper removed the whole workspace, destroying untracked evidence files and nested worktrees that the merged-branch check never covers. Rank holds at 39 because it is already critical; the fix must now gate on untracked/nested content, not only branch merge state.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3565",
      "rank": 44,
      "size": "M",
      "importance": "critical",
      "score": 88,
      "condition": "ok",
      "dependsOn": [],
      "why": "Failed review spawn wedges 'starting', and an all-lanes infra failure is synthesized as a real CHANGES REQUESTED verdict.",
      "rationale": "New this pass. Three review-lifecycle defects, one of them severe: when all four reviewer lanes died at spawn on a record lock, the supervisor wrote a synthesis declaring CHANGES REQUESTED with every lane marked failed — an infrastructure flake recorded as a real code verdict. It was caught only because a human was watching live. Same integrity family as PAN-3283 and PAN-2746.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3554",
      "rank": 45,
      "size": "M",
      "importance": "critical",
      "score": 88,
      "condition": "needs-refinement",
      "dependsOn": [],
      "why": "Red main has no mechanical owner: it hid for ~5h because the merge gate renders red main as an empty queue, not an alarm.",
      "rationale": "New this pass. Main stayed red for about five hours because nothing owns the state 'the latest main-push CI run failed' — no needs-you, no activity entry, no strike recommendation. The failure actively hides itself: the merge gate renders red main as an empty eligible set, so the operator sees a quiet queue rather than an alarm. Detection must not depend on the flywheel being awake, since it frequently is not. Condition changed after the PAN-3917 cut: the merge gate that rendered red main as an empty queue was deleted by the cut; red-main ownership still needs a home — re-scope.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3532",
      "rank": 46,
      "size": "S",
      "importance": "critical",
      "score": 88,
      "condition": "ok",
      "dependsOn": [],
      "why": "CI runs only a hand-picked slice of the frontend suite, so main stayed red on frontend for hours while every run reported green.",
      "rationale": "New this pass. The CI test job runs root npm test, whose frontend leg is a hand-picked list of files, so two frontend test files were red on main for hours while every main CI run reported success. Green CI that does not mean green is worse than no CI, because every downstream gate and every close-out trusts it.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6132",
      "rank": 46,
      "size": "L",
      "importance": "high",
      "score": 62,
      "condition": "ok",
      "dependsOn": [
        "PAN-6131",
        "PAN-6129"
      ],
      "why": "Isolation stays off until a sandboxed agent runs plan to merge-main with zero operator prompts; needs an E2E test over SSH remotes.",
      "rationale": "New substrate issue recording the decision to keep agent isolation off; it is the acceptance gate for re-enabling it, so it follows the open sandbox git fixes PAN-6131 and PAN-6129. Isolation being off means it does not block the pipeline today.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4241",
      "rank": 47,
      "size": "XS",
      "importance": "high",
      "score": 80,
      "condition": "ok",
      "dependsOn": [],
      "why": "computeWorkspaceRepoRoots joins an absolute repoPath, so polyrepo repos named unlike their path (fe/frontend) are skipped by pan task done.",
      "rationale": "New this pass. computeWorkspaceRepoRoots builds its fallback candidate by joining the workspace path with an absolute repoPath, so any polyrepo repo whose configured name differs from its directory is never found. That makes pan task done refuse valid Item trailers and also affects head snapshots and merge completeness for MYN. The fix is a one-line candidate change plus a test, and a symlink workaround exists, so it ranks high rather than critical.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5167",
      "rank": 48,
      "size": "S",
      "importance": "critical",
      "score": 88,
      "condition": "ok",
      "dependsOn": [],
      "why": "Post-merge lifecycle refuses forever on one transient GitHub fetch failure; agent stays running and close-out is blocked.",
      "rationale": "New substrate bug placed in a freed critical-tier slot. One transient fetch failure leaves a merged issue in_review with a live agent and needs manual kill plus pan close --force, the same failure class as PAN-4675.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6083",
      "rank": 49,
      "size": "M",
      "importance": "high",
      "score": 76,
      "condition": "ok",
      "dependsOn": [],
      "why": "Polyrepo close-out rm -r's the wrapper after git worktree remove fails, leaving stale worktree entries in every member repo.",
      "rationale": "New substrate issue. Every MYN close-out on 2026-12-05 left prunable worktree entries in four member repos, keeping branches marked checked out. The cause and fix are named in teardown-workspace.ts with tests, so it sits beside the polyrepo reaper bugs PAN-4240 and PAN-4241.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3085",
      "rank": 50,
      "size": "XS",
      "importance": "critical",
      "score": 88,
      "condition": "needs-refinement",
      "dependsOn": [],
      "why": "Review feedback is written to .overdeck/feedback but agents and the deacon merge gate are pointed at a nonexistent .pan/feedback.",
      "rationale": "New this pass and a one-line class of defect with outsized cost. Review feedback is written to the resolved .overdeck/feedback directory but the path handed to the work agent is a hardcoded .pan/feedback that no longer exists after the rebrand, and the deacon merge gate reads the same dead path. Agents are told to fix findings they cannot find, and the gate counts zero feedback files no matter how many exist. Condition changed after the PAN-3917 cut: the deacon merge gate is gone; only the agent-side .pan/feedback path pointer remains to verify — re-scope.",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-3653",
      "rank": 51,
      "size": "M",
      "importance": "critical",
      "score": 86,
      "condition": "ok",
      "dependsOn": [],
      "why": "A strike blocked on red main has no owner that wakes it when main goes green; the session stays alive so recover refuses it.",
      "rationale": "New this pass, labelled blocks-main. A strike that correctly stops because its gate is blocked by red main has no owner that wakes it when main goes green: the session stays alive, so liveness calls it healthy and pan recover refuses with 'already has a live harness runtime'. The urgent path exists precisely to unblock the pipeline fast, so a strike that silently idles through the clearing of its own blocker defeats the mechanism.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6082",
      "rank": 52,
      "size": "M",
      "importance": "high",
      "score": 72,
      "condition": "ok",
      "dependsOn": [],
      "why": "DoD gate never reads a GitLab MR's merge commit, so close-out skips rows 6 (on main) and 8 (deployed) for every GitLab issue.",
      "rationale": "New substrate issue. Close-out on GitLab projects (all of MYN) cannot verify main containment or deploy, so the evidence goes into Linear by hand. The fix is scoped to dod-gate.ts with tests, and it sits beside PAN-2954, the other GitLab post-merge gap.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3805",
      "rank": 53,
      "size": "S",
      "importance": "critical",
      "score": 86,
      "condition": "needs-refinement",
      "dependsOn": [],
      "why": "Codex idle poke spawns codex exec instead of the app-server door; failed sends still tick the counter and pause healthy agents",
      "rationale": "Idle remediation is now deacon-lite nudge routines; triage asks to verify the Codex app-server delivery bypass against that implementation. The persistent-session invariant still forbids codex exec; rank held.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5139",
      "rank": 54,
      "size": "M",
      "importance": "critical",
      "score": 86,
      "condition": "ok",
      "dependsOn": [],
      "why": "pan reload refuses both generations when the pan shim points at the non-live generation; deploys stall.",
      "rationale": "New substrate bug placed in a freed critical-tier slot. Any launch from the non-live generation repoints the shim, after which every pan reload refuses, so merged fixes stop shipping.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3560",
      "rank": 55,
      "size": "M",
      "importance": "critical",
      "score": 86,
      "condition": "ok",
      "dependsOn": [],
      "why": "PTY supervisor overloads under concurrent review convoys; fleet-wide 502 'input echo confirmation failed' kills resumes and feedback.",
      "rationale": "New this pass. Under concurrent review convoys the PTY supervisor returns 502 'input echo confirmation failed' fleet-wide, so no agent can be booted or re-booted and pipeline feedback delivery fails while load is high — confirmed across at least six unrelated agents in one hour. Delivery failing exactly when the pipeline is busiest is what turns a load spike into a stall.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4439",
      "rank": 57,
      "size": "S",
      "importance": "high",
      "score": 84,
      "condition": "ok",
      "dependsOn": [],
      "why": "CI relay has no backstop for webhooks missed during pan reload; red test jobs never reach the agent, PRs stall",
      "rationale": "New issue. The polling backstop for the CI failure relay was deleted in the Cut, so a check that completes while the dashboard reloads is never relayed and the PR stalls. Reloads are frequent, and its stated dependency PAN-4432 has closed, so it ranks high in the pipeline block.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4392",
      "rank": 58,
      "size": "XS",
      "importance": "high",
      "score": 82,
      "condition": "ok",
      "dependsOn": [],
      "why": "pan task done accepts an Item: trailer from another issue's merged commit (history-wide grep); gate passes with no evidence",
      "rationale": "New issue. hasTrailerCommit greps all reachable history, so generic item ids such as docs or tests are satisfied by any merged commit and the checklist gate certifies work that was never committed. It is a gate-integrity hole with an XS fix.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3500",
      "rank": 59,
      "size": "S",
      "importance": "critical",
      "score": 86,
      "condition": "ok",
      "dependsOn": [],
      "why": "A review sub-role edited seven tracked files after writing its report and the changes were auto-committed into the feature history.",
      "rationale": "New this pass. A review sub-role that had already written its report was resumed by a later message and edited seven tracked files, and pan start --fresh then auto-committed those reviewer-owned changes into the feature history during sync-main. Review isolation is currently prompt-level only; it has to be mechanical, because a contaminated branch is very hard to detect after the fact.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3313",
      "rank": 60,
      "size": "S",
      "importance": "critical",
      "score": 86,
      "condition": "ok",
      "dependsOn": [],
      "why": "A transient upstream stream error benches CLIProxy's only auth: ~70% of GPT-routed inference 503s with a message that blames credentials.",
      "rationale": "New this pass. A transient upstream stream error benches CLIProxy's only auth entry, so every GPT-routed request returns 503 auth_unavailable until an internal cooldown lapses — 35 failures against 14 successes in one hour, with valid credentials throughout. The message reads as 'your credentials are gone' and sends the operator to re-authenticate, which fixes nothing. Every GPT-routed agent on the machine is affected at once.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6393",
      "rank": 61,
      "size": "L",
      "importance": "high",
      "score": 68,
      "condition": "ok",
      "dependsOn": [],
      "why": "Epic: make pickup honour hard dependencies and conflict zones, then rework Backlog/Home. Children #6394-6398 filed with PRD.",
      "rationale": "Children PAN-6394 to PAN-6398 and a PRD are now filed, so the epic is no longer needs-refinement; it is lifted to high because no pickup code reads dependencies today, so the Flywheel can start an issue before its prerequisite lands.",
      "gate": "auto",
      "planning": "auto",
      "isEpic": true
    },
    {
      "issue": "PAN-4391",
      "rank": 62,
      "size": "S",
      "importance": "high",
      "score": 80,
      "condition": "ok",
      "dependsOn": [],
      "why": "pan worker run fails in polyrepo workspaces because the root is not a git repo; delegation is broken for MYN",
      "rationale": "New issue. Worker delegation is the supported path for sub-tasks, and it fails outright in every polyrepo workspace, so MYN issues cannot delegate without a manual --cwd workaround. Polyrepo correctness bugs sit in the high band in this sequence.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6394",
      "rank": 63,
      "size": "L",
      "importance": "high",
      "score": 72,
      "condition": "ok",
      "dependsOn": [],
      "why": "Sequence schema v2: conflict zones, edges as the one dependency form, no informs, cycle refusal, 1..N ranks; sequencer prompt.",
      "rationale": "First child of the lifted PAN-6393 epic and the base every other child needs; it also fixes the tied-rank bug PAN-3498.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6395",
      "rank": 64,
      "size": "L",
      "importance": "high",
      "score": 70,
      "condition": "ok",
      "dependsOn": [
        "PAN-6394"
      ],
      "why": "Pickup (selectStartable, pan backlog next, Flywheel, autonomous gate) refuses issues with open hard deps or a busy conflict zone.",
      "rationale": "Second child of PAN-6393 and the one that changes pipeline behaviour: it makes the Flywheel honour dependencies; it waits on the schema in PAN-6394.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2706",
      "rank": 66,
      "size": "M",
      "importance": "high",
      "score": 84,
      "condition": "needs-refinement",
      "dependsOn": [],
      "why": "Ghost test sessions absorb every test dispatch",
      "rationale": "Triage: verify whether a never-kicked-off test session can still absorb dispatch under the current liveness model. Rank held.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5228",
      "rank": 67,
      "size": "S",
      "importance": "high",
      "score": 82,
      "condition": "ok",
      "dependsOn": [],
      "why": "Advisory CodeRabbit journal entries land last and hide stalled reviews from recoverStalledReviews and other last-entry readers.",
      "rationale": "New pipeline bug placed in a freed critical-tier slot. Reviews whose reviewers die after a CodeRabbit post are never re-dispatched, and PAN-5218 widened the masking.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5661",
      "rank": 68,
      "size": "S",
      "importance": "high",
      "score": 72,
      "condition": "ok",
      "dependsOn": [],
      "why": "Issue panel says 'Nothing needs you yet' while the Flywheel holds the issue as needs-you; read needsYouIssueIds in StatusNarrative.",
      "rationale": "New substrate-improvement bug with a clear root cause and fix: StatusNarrative.tsx derives needsYou from pipeline state only, so Flywheel needs-you items (already in the frontend as needsYouIssueIds) never reach the issue panel, and an unplanned idle issue reads as 'Planning what to build'. The label sets a high floor and it directly serves the operator's UI-discoverability priority, but it unblocks no other work, so it sits with the other high, small substrate bugs at rank 69.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5823",
      "rank": 68,
      "size": "S",
      "importance": "high",
      "score": 70,
      "condition": "ok",
      "dependsOn": [],
      "why": "pan hygiene --fix-safe deletes remote branches by name match alone; check tip equals merged headRefOid before deleting.",
      "rationale": "New bug found reviewing the PAN-5698 follow-up: the remote branch delete can drop unmerged commits. Destructive and small, so it takes the slot the closed PAN-5698 left at 68.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4550",
      "rank": 69,
      "size": "XS",
      "importance": "medium",
      "score": 64,
      "condition": "ok",
      "dependsOn": [],
      "why": "Two unit tests read host state (DASHSCOPE_BASE_URL, git-ignored .map files), so pan release check reports false reds locally",
      "rationale": "Found cutting v0.65.0: CI was green but the local release check failed on two host-dependent tests. XS fix that removes false reds from the release verb, so it sits above routine medium work.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4566",
      "rank": 70,
      "size": "S",
      "importance": "high",
      "score": 72,
      "condition": "ok",
      "dependsOn": [],
      "why": "A failed replayEvents leaves the coordinator un-bootstrapped; tab defers live events with no banner. PAN-4559 fallback has landed.",
      "rationale": "Rank held at 63 but now unblocked: PAN-4559 closed, so the snapshot fallback this fix routes failures to is on main and work can start.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5653",
      "rank": 70,
      "size": "S",
      "importance": "high",
      "score": 62,
      "condition": "ok",
      "dependsOn": [],
      "why": "3 CodeRabbit findings on merged PAN-5648; 2 Major: stack lock does not fence a stale holder, file-lock release can delete a new lock.",
      "rationale": "New CodeRabbit follow-up on the just-merged PAN-5648 stack-lock fixes. Two Major findings are lock races in the shared file-lock and stack lock that guard container stop/restore, so it ranks beside its parent as high-importance substrate hardening.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5193",
      "rank": 71,
      "size": "XS",
      "importance": "high",
      "score": 80,
      "condition": "ok",
      "dependsOn": [],
      "why": "PRD-first gate reads a short main stub before the full workspace draft and refuses finalize for epic children.",
      "rationale": "New planning bug placed in a freed high-tier slot. It blocks pan plan finalize for every epic child with a stub draft on main; the fix is a candidate-order change plus one test.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2940",
      "rank": 72,
      "size": "M",
      "importance": "critical",
      "score": 92,
      "condition": "ok",
      "dependsOn": [],
      "why": "Three red-mains in one day from direct-push series bypassing PR CI",
      "rationale": "Three red-mains in one day from direct-push series bypassing PR CI — conversations need a pre-merge CI surface.",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-6193",
      "rank": 72,
      "size": "M",
      "importance": "high",
      "score": 60,
      "condition": "ok",
      "dependsOn": [],
      "why": "11 CodeRabbit findings (7 Major) on merged PAN-4593 Semgrep Platform: token leaks to child envs, secret-redaction YAML gaps.",
      "rationale": "New auto-filed follow-up: the merged Semgrep Platform tier can pass the Platform token into agent child processes and the redaction scan misses valid YAML forms, so this security follow-up sits with similar Major CodeRabbit follow-ups (PAN-5653) in the active top tier.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3708",
      "rank": 73,
      "size": "M",
      "importance": "critical",
      "score": 84,
      "condition": "ok",
      "dependsOn": [],
      "why": "pan strike dies at git worktree list on a polyrepo wrapper — the urgent-strike escape hatch is unavailable for MYN-class projects.",
      "rationale": "New this pass. pan strike dies at git worktree list --porcelain on a polyrepo wrapper root, which is not a git repository, so the urgent-strike escape hatch is simply unavailable for MYN-class projects. pan swarm already understands nested repos; strike must use the same project repository inventory. Duplicate of PAN-3040 — close one when this lands.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3605",
      "rank": 74,
      "size": "XS",
      "importance": "high",
      "score": 84,
      "condition": "ok",
      "dependsOn": [],
      "why": "Supply chain: lint-effect-diagnostics npx fell back to the registry and ran a squatted unscoped package; pin the scoped local bin.",
      "rationale": "New this pass and the only supply-chain finding in the batch. A stale node_modules made npx fall back to the registry, where the unscoped effect-language-service name is claimed by a third party, and npm installed and executed it non-interactively. The payload was benign this time; the name stays third-party-controlled, so a malicious patch release would run on any machine in the same state. The fix is small and the downside is unbounded.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5133",
      "rank": 75,
      "size": "M",
      "importance": "high",
      "score": 78,
      "condition": "ok",
      "dependsOn": [],
      "why": "pan pause cannot hold a planned issue whose deferred work-agent start is retried; no operator door to stop it.",
      "rationale": "New substrate bug placed in a freed high-tier slot. Under memory pressure the operator has no supported way to stop a deferred start, and the Flywheel had to write the journal directly.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4792",
      "rank": 76,
      "size": "S",
      "importance": "high",
      "score": 72,
      "condition": "ok",
      "dependsOn": [],
      "why": "Paste guard only knows numbered menus; a failed paste presses Enter into unnumbered selects, silently setting defaultMode=auto.",
      "rationale": "New bug found while planning PAN-4738: the tmux paste guard misses Claude Code's unnumbered select dialogs, so a failed paste's fallback Enter can answer them, including a silent permission-mode change. PAN-4738 removes the one known trigger on Fly, so it ranks with the high-tier delivery bugs rather than the top tier.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3557",
      "rank": 77,
      "size": "S",
      "importance": "critical",
      "score": 84,
      "condition": "ok",
      "dependsOn": [],
      "why": "Post-merge label writes have no retry; a 403 hides a merged issue from the verify-on-main sweep while lifecycle reports success.",
      "rationale": "New this pass. Post-merge label application has no retry, so a rate-limited 403 leaves a merged issue without its verifying-on-main label — and the verify-on-main phase enumerates by that label, which makes the issue invisible to the phase that owns it. Lifecycle reported 'completed' throughout, so nothing noticed for 45 minutes.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3543",
      "rank": 78,
      "size": "S",
      "importance": "critical",
      "score": 84,
      "condition": "ok",
      "dependsOn": [],
      "why": "Completed-handoff agents are unstartable: start, --fresh and reset-session all refuse while the refusal itself recommends --fresh.",
      "rationale": "New this pass. A completed-handoff agent owed rework after a blocked verdict cannot be started at all: pan start refuses and recommends --fresh, --fresh gives the identical refusal, and reset-session is refused too because the durable plane reconstructs the session pointer. The refusal message names an action the operator cannot take, which is the self-contradictory-deadlock family PAN-3526 opened.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5808",
      "rank": 79,
      "size": "M",
      "importance": "high",
      "score": 68,
      "condition": "ok",
      "dependsOn": [],
      "why": "Follow-ups to the merged #5696 tracker-text trust fix: Linear/Jira author mapping, discussion sync, App identity, titles, docs.",
      "rationale": "PAN-5696 merged in PR #5806, so this follow-up is unblocked and moves up one rank into the slot PAN-5696 left.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3314",
      "rank": 80,
      "size": "M",
      "importance": "critical",
      "score": 84,
      "condition": "ok",
      "dependsOn": [],
      "why": "One cgroup holds every agent pane, so a single hungry agent inflates the unit and oomd kills the whole fleet — twice now.",
      "rationale": "New this pass. Every agent pane is a child of one transient tmux-server unit, so agent memory is the unit's memory and systemd-oomd's kill decision is all-or-nothing: one hungry agent takes the entire fleet with it. That has now happened twice, the second time killing seven work agents, four strikes and a live review convoy. Blast-radius containment is a different fix from choosing a better victim.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5996",
      "rank": 81,
      "size": "M",
      "importance": "high",
      "score": 66,
      "condition": "ok",
      "dependsOn": [],
      "why": "Isolated agents still read the operator gh token; mint a repo-scoped push credential per agent, then deny the gh config dir.",
      "rationale": "New security follow-up to PAN-5754 agent isolation: closes the largest residual risk listed in agent-isolation.mdx. Follows PAN-5754 landing.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5636",
      "rank": 82,
      "size": "S",
      "importance": "medium",
      "score": 62,
      "condition": "ok",
      "dependsOn": [],
      "why": "UI follow-up to PAN-5633: row state word and composer notice (with Hand off) for failed Codex turns; needs 5633's providerError.kind.",
      "rationale": "New issue split from PAN-5633's PRD (D13); it only reads server fields PAN-5633 adds, so it ranks behind that in-pipeline fix as a small medium-value UI follow-up. Dependencies PAN-5633 closed, so they are dropped from dependsOn; the rank stays because it already reflects the unblocked work.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5997",
      "rank": 82,
      "size": "M",
      "importance": "medium",
      "score": 58,
      "condition": "ok",
      "dependsOn": [],
      "why": "Isolated agents can reach any loopback service (CLIProxy, Traefik API); add a port filter that allows only the dashboard port.",
      "rationale": "New security follow-up to PAN-5754: a residual risk with a clear fix (local forwarding proxy), lower exposure than the credential leak in PAN-5996.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6159",
      "rank": 82,
      "size": "M",
      "importance": "medium",
      "score": 62,
      "condition": "ok",
      "dependsOn": [],
      "why": "Skills page GET/PUT /api/skills/overrides takes 4-74 s on a busy dashboard (threadpool queueing); 230 ms standalone. Cache the catalog.",
      "rationale": "New measured dashboard latency bug with a clear fix; ranked with other dashboard responsiveness work.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6213",
      "rank": 82,
      "size": "M",
      "importance": "medium",
      "score": 62,
      "condition": "ok",
      "dependsOn": [],
      "why": "Stage remounts the visible pane on a split; composer loses focus and the last ~300 ms of typing, including on agent browser_open reveals.",
      "rationale": "New UI bug found in PAN-6042 UAT; placed beside comparable operator-UX bugs (PAN-5636, PAN-6211). Clear cause, repro and expected fix.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3234",
      "rank": 83,
      "size": "S",
      "importance": "critical",
      "score": 84,
      "condition": "needs-refinement",
      "dependsOn": [],
      "why": "Agents freeze indefinitely on blocking choice menus and no health surface notices; the detector is wired only to delivery refusal.",
      "rationale": "Triage: verify whether blocking-choice-menu detection is wired to the current liveness/health surface. Rank held.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5642",
      "rank": 83,
      "size": "M",
      "importance": "medium",
      "score": 64,
      "condition": "ok",
      "dependsOn": [],
      "why": "Plan-action endpoints accept approval without matching toolUseId; a stale dialog can approve a plan the operator never reviewed.",
      "rationale": "New issue: write-side validation gap in both plan-action routes, flagged on PR #5639 (PAN-5604). The fix is concrete (send toolUseId, 409 on mismatch) but CodeRabbit scoped it as heavy; ranked with recent operator-input correctness bugs.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5998",
      "rank": 83,
      "size": "S",
      "importance": "medium",
      "score": 52,
      "condition": "needs-refinement",
      "dependsOn": [],
      "why": "Uncredentialed loopback requests relayed by a local proxy are judged by the relay; relay identification rule still undecided.",
      "rationale": "New security follow-up to PAN-5754; the body asks for a decision on how relays are identified, so it needs refinement before work.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6002",
      "rank": 84,
      "size": "M",
      "importance": "medium",
      "score": 52,
      "condition": "needs-refinement",
      "dependsOn": [],
      "why": "Isolated agents can add new top-level files to the shared git dir; a plain deny breaks git, so the fix approach is still open.",
      "rationale": "New security follow-up to PAN-5754 (residual R-13); the body leaves the mechanism open, so it sits beside PAN-5998 as needs-refinement.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6490",
      "rank": 84,
      "size": "S",
      "importance": "medium",
      "score": 50,
      "condition": "ok",
      "dependsOn": [],
      "why": "Isolation exclude block written to shared info/exclude leaks into a worktree added later; could hide a real .gitmodules from git status.",
      "rationale": "CodeRabbit follow-up from PAN-6162's PR #6488. PAN-6162 has now merged, so its dependency is cleared; the rank stays at 84 because the leak is bounded while isolation is off.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5668",
      "rank": 85,
      "size": "S",
      "importance": "medium",
      "score": 58,
      "condition": "needs-refinement",
      "dependsOn": [],
      "why": "Suspected: same-name recreated Codex/ACP/Kimi convs serve old transcript by tmux name; verify, then filter by createdAt",
      "rationale": "New issue found while planning PAN-5665. Non-Claude transcript lookups resolve by tmux session name with a fallback, so a recreated conversation may show the previous run's file until the new one writes; the code sites are named but the bug is unconfirmed, so it is needs-refinement and ranks beside the other medium follow-ups.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6004",
      "rank": 85,
      "size": "XL",
      "importance": "high",
      "score": 64,
      "condition": "ok",
      "dependsOn": [],
      "why": "Epic, isolation layer 2: no operator-authority process runs, installs or builds agent-writable files; layer 1 (#5754) merged.",
      "rationale": "PAN-5754 (isolation layer 1) merged, so this epic's prerequisite is gone; rank holds at 85 with the isolation follow-ups because its children are not yet filed as issues.",
      "gate": "auto",
      "planning": "auto",
      "isEpic": true
    },
    {
      "issue": "PAN-3118",
      "rank": 86,
      "size": "S",
      "importance": "critical",
      "score": 84,
      "condition": "needs-refinement",
      "dependsOn": [],
      "why": "Model-specific quota exhaustion is invisible everywhere but the pane: four planning agents read 'running' at $0.00 with no fallback.",
      "rationale": "Triage: verify \"running at $0.00 with no capacity fallback\" against the current liveness definition. Rank held.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3100",
      "rank": 88,
      "size": "S",
      "importance": "critical",
      "score": 84,
      "condition": "ok",
      "dependsOn": [],
      "why": "The test role evaluates the dirty working tree, so a live work agent's uncommitted edits are recorded as the issue's test failure.",
      "rationale": "New this pass. The test role evaluates the workspace working tree rather than the reviewed commit, so a live work agent's in-progress uncommitted edits are counted against the issue — the gate's own artifact diagnosed it exactly, failing on a file the reviewed commit never touched. Combined with PAN-3104, which replays the stale artifact, it becomes a durable trap.",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-4213",
      "rank": 89,
      "size": "M",
      "importance": "high",
      "score": 80,
      "condition": "ok",
      "dependsOn": [],
      "why": "Merge-train follow-ups from #4066 (merged): stamp-vs-pin mismatch, reset --keep can strand agent commits, fetch retry, tests",
      "rationale": "Rank held at 82; its dependency closed. PAN-3983 closed 2026-09-25 when PR #4066 merged, so these seven follow-ups now harden code that is on main. Items 2 and 5 are real merge-path correctness hazards: a success status can sit on a head that never landed, and git reset --keep can move an agent commit off its branch. Each item names its file, so the work is well defined and is now startable.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5263",
      "rank": 90,
      "size": "M",
      "importance": "high",
      "score": 74,
      "condition": "ok",
      "dependsOn": [],
      "why": "Pipeline membership sees zero open overdeck issues: the App token lacks issues permission and the gh fallback never runs.",
      "rationale": "New bug placed in a freed high-tier slot. Phase labels are ignored for overdeck and every gather refetches ~492 numbers; the fix needs care because it raises candidate count.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5909",
      "rank": 91,
      "size": "XS",
      "importance": "high",
      "score": 60,
      "condition": "ok",
      "dependsOn": [],
      "why": "Re-review refusal hint omits the dirty polyrepo member; drop a test-only export. PAN-5881 merged, so unblocked.",
      "rationale": "Its parent fix PAN-5881 merged and closed, so the dependency is dropped; rank stays because it already reflects the unblocked follow-up.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6102",
      "rank": 91,
      "size": "S",
      "importance": "high",
      "score": 60,
      "condition": "ok",
      "dependsOn": [],
      "why": "Two plan-usage 401 paths never set httpStatus, so they skip the 6h park and hit providers every 15 min; small fix with tests.",
      "rationale": "PAN-6055 merged (#6096), so this substrate fix is unblocked; lifted from 180 to 91 beside other small unblocked high-importance fixes.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3043",
      "rank": 93,
      "size": "S",
      "importance": "critical",
      "score": 84,
      "condition": "needs-refinement",
      "dependsOn": [],
      "why": "Provider health is probed only at spawn, so a mid-run 403 quota refusal leaves an agent 'running' for days holding a slot.",
      "rationale": "Triage: verify days-stale \"running\" against the current liveness definition (idle = stale work activity). Rank held.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1824",
      "rank": 94,
      "size": "S",
      "importance": "high",
      "score": 84,
      "condition": "ok",
      "dependsOn": [],
      "why": "Fix flaky main CI: fake timers + @slow exclusion for real-timer test family",
      "rationale": "Re-ranked up (prior rank 83, score 78). Four issues filed since the last pass — PAN-3243, PAN-3492, PAN-3520 and PAN-2421 — all trace red or flaky main to real-timer tests under load. This is the shared fix for that family and it is now marked ready, so it should sit with the other CI-integrity work rather than behind it.",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-2421",
      "rank": 94,
      "size": "XS",
      "importance": "high",
      "score": 81,
      "condition": "ok",
      "dependsOn": [],
      "why": "Server route and CLI tests time out under CI load on unrelated PRs; 7 tests now quarantined. Root-cause the contention.",
      "rationale": "Rank raised from 150 to 94, beside its sibling PAN-1824: on 2026-12-12 two more tests in this timeout class failed a CI shard on unrelated PR #6457 and were quarantined, so the flake family keeps growing and keeps costing merge time on in-pipeline PRs.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2932",
      "rank": 95,
      "size": "S",
      "importance": "high",
      "score": 83,
      "condition": "ok",
      "dependsOn": [
        "PAN-2337"
      ],
      "why": "intermittent dashboard boot wedge between Cloister start and ReadModel bootstrap leaves :3011 unbound (Bad Gateway) after pan reload",
      "rationale": "Intermittent dashboard boot wedge between Cloister start and ReadModel bootstrap leaves :3011 unbound (502) after pan reload.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5810",
      "rank": 95,
      "size": "M",
      "importance": "high",
      "score": 62,
      "condition": "needs-refinement",
      "dependsOn": [],
      "why": "Containerized dashboards still trust every peer on attached networks; needs a decision among 3 options before work.",
      "rationale": "New security follow-up to PAN-5697. A dev or UAT stack dashboard accepts uncredentialed calls from any container on its networks, and that stack holds a GITHUB_TOKEN. The body lists three options with no choice made, so it is needs-refinement and ranks next to PAN-5697.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6572",
      "rank": 95,
      "size": "S",
      "importance": "high",
      "score": 64,
      "condition": "ok",
      "dependsOn": [],
      "why": "Pipeline membership rejects projects with only issue_prefixes (Missing issue_prefix), so Linear-routed projects never join the pipeline.",
      "rationale": "New bug: the Linear project question writes issue_prefixes only, so such projects silently get no pipeline membership; ranked beside PAN-5263.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2337",
      "rank": 97,
      "size": "XS",
      "importance": "critical",
      "score": 90,
      "condition": "ok",
      "dependsOn": [],
      "why": "Reload/build atomicity: an in-place `npm run build` under a live dashboard breaks new PTY-supervisor spawns until restart",
      "rationale": "Reload/build atomicity — an in-place npm run build under a live dashboard breaks new PTY-supervisor chunks.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6026",
      "rank": 97,
      "size": "S",
      "importance": "medium",
      "score": 60,
      "condition": "ok",
      "dependsOn": [],
      "why": "Create summary fork and Hand off stay on the original conversation, so follow-ups typed during a slow fork land in the wrong one.",
      "rationale": "New issue: after a fork or handoff the dashboard stays on the source, and messages typed while the fork prepares go to the wrong conversation.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6158",
      "rank": 97,
      "size": "S",
      "importance": "medium",
      "score": 58,
      "condition": "ok",
      "dependsOn": [],
      "why": "Project home Needs-you rows for Flywheel items repeat the bare issue id as title; show needs-you text. Same family as PAN-6118/6130.",
      "rationale": "New small UI bug in the id-only-title family (PAN-6118, PAN-6130); visible in tutorial footage, so placed with other S UI fixes.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6293",
      "rank": 98,
      "size": "XS",
      "importance": "medium",
      "score": 44,
      "condition": "ok",
      "dependsOn": [],
      "why": "Read ChatGPT's /mcp refusal entry on a live connect; close if it is the version probe, else fix per spec.",
      "rationale": "PAN-6291 closed, so this live-connect check is no longer blocked; rank held at 98, since it is a medium XS check with no expected code change.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6384",
      "rank": 98,
      "size": "XS",
      "importance": "medium",
      "score": 44,
      "condition": "ok",
      "dependsOn": [],
      "why": "Follow-up to merged PAN-6382: measure PRD document-variant open latency (NFR-1) in a browser; lower the limit if 5 s is missed.",
      "rationale": "Its only dependency, PAN-6382, merged and closed on 2026-12-10, so this XS browser check is now unblocked and moves up beside similar verification tasks.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2957",
      "rank": 100,
      "size": "XS",
      "importance": "high",
      "score": 83,
      "condition": "ok",
      "dependsOn": [
        "PAN-2337"
      ],
      "why": "npm run build intermittently produces stale frontend bundles",
      "rationale": "npm run build intermittently produces stale frontend bundles, deploying pre-edit code.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2758",
      "rank": 102,
      "size": "S",
      "importance": "critical",
      "score": 90,
      "condition": "needs-refinement",
      "dependsOn": [],
      "why": "Provider capacity error silently zombies a spawned agent: willRetry=false, turn reported completed, state stays status=running forever",
      "rationale": "Triage: verify whether a provider-capacity zombie can still read as running under the current liveness definition. Rank held.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2817",
      "rank": 103,
      "size": "M",
      "importance": "high",
      "score": 83,
      "condition": "needs-refinement",
      "dependsOn": [],
      "why": "Idle-at-prompt work/review agents are never redriven: gpt-5.6-sol sessions stop at the composer mid-task and sit for hours",
      "rationale": "Triage: idle-at-prompt redrive is now deacon-lite's stuck-work-nudge routine; verify the composer-freeze detection gap against it. Rank held.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5943",
      "rank": 104,
      "size": "S",
      "importance": "high",
      "score": 55,
      "condition": "ok",
      "dependsOn": [],
      "why": "Sprites exec puts base64 credentials in the WebSocket URL, now on main; move secrets to exec stdin. Needs live stdin-frame check.",
      "rationale": "The Sprites provider (PAN-5838) merged, so credentials in the exec WebSocket URL now ship on main where proxies and logs can capture them. That makes it a live security fix, so it rises to high importance and ranks with the other security work at 103.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5936",
      "rank": 105,
      "size": "S",
      "importance": "high",
      "score": 56,
      "condition": "ok",
      "dependsOn": [],
      "why": "Hardening follow-up to PAN-5814: swap the review-free .pan/ blocklist for an allowlist in the merge door and pre-sync writer.",
      "rationale": "New substrate-improvement issue, so it gets the high-importance floor. It closes a look-alike folder-name gap that could let a .pan/ path skip review, but the body calls it low-priority hardening, so it sits beside similar small security follow-ups (PAN-5888, PAN-5909) rather than above the pipeline-blocking substrate work.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6103",
      "rank": 105,
      "size": "S",
      "importance": "high",
      "score": 58,
      "condition": "ok",
      "dependsOn": [],
      "why": "deduplicateEvents can drop cost lines (malformed/partial, no fsync, rename-window appends); simplest fix deletes the unused route.",
      "rationale": "New substrate data-safety bug from the PAN-6090 review; exposure is low because only an unused, slated-for-deletion route calls it, so it ranks with the other hardening follow-ups rather than near the top.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2569",
      "rank": 106,
      "size": "XS",
      "importance": "critical",
      "score": 88,
      "condition": "ok",
      "dependsOn": [],
      "why": "planning finalizes (issue→planned) but work agent does not auto-spawn",
      "rationale": "Planning finalizes (issue->planned) but the work agent never auto-spawns — silent handoff break.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4269",
      "rank": 107,
      "size": "M",
      "importance": "high",
      "score": 76,
      "condition": "ok",
      "dependsOn": [],
      "why": "macOS conversations hang on 'Working…'/'waiting for transcript'; governor ruled out, root cause unknown (delivery or transcript find).",
      "rationale": "New since the prior run: conversations that never progress make Overdeck unusable on macOS, so importance is high, but the cause still needs a Mac repro, so it ranks in the high-bug band at the free rank 99 rather than with the pipeline-blocking criticals.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3811",
      "rank": 108,
      "size": "M",
      "importance": "high",
      "score": 78,
      "condition": "ok",
      "dependsOn": [],
      "why": "The PAN-3809 emergency strike prunes BuildKit unconditionally; inventory, bounded reclaim door and retention floor are still missing",
      "rationale": "New this pass. Code inspection at the strike head shows disk-pressure-patrol.ts shelling straight to docker builder prune --all --force, with no BuildKit bytes in the canonical inventory, no candidate through the resource reclaim door and no age or size floor. The partial strike is a fine urgent backstop, but closing PAN-3809 on it would quietly drop requirements 1-3. Ranked directly behind its parent so the completion work is not forgotten once the emergency lands. Dropped dependsOn PAN-3809 (closed since the prior run).",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2179",
      "rank": 109,
      "size": "S",
      "importance": "high",
      "score": 82,
      "condition": "needs-refinement",
      "dependsOn": [],
      "why": "relaunch can leave a zombie agent",
      "rationale": "Triage: verify the no-kickoff zombie gap against the current liveness definition (stale work activity, not a mirror label). Rank held.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2169",
      "rank": 110,
      "size": "S",
      "importance": "high",
      "score": 82,
      "condition": "needs-refinement",
      "dependsOn": [],
      "why": "kimi agent silently frozen at 100% ctx (no thrown overflow error) not caught by CONTEXT_OVERFLOW_PATTERNS",
      "rationale": "Triage: now deacon-lite's stuck-work-nudge routine; verify the ctx-saturation heuristic gap against that routine. Rank held.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3697",
      "rank": 112,
      "size": "XS",
      "importance": "high",
      "score": 82,
      "condition": "ok",
      "dependsOn": [],
      "why": "Deployed dashboard PATH omits Bun, so verification workers hit 'bun: not found' before the required install gate.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3633",
      "rank": 113,
      "size": "S",
      "importance": "high",
      "score": 82,
      "condition": "ok",
      "dependsOn": [],
      "why": "Strike workspaces spawn without @types, so the contract's own typecheck gate fails and agents abort reporting a false red main.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4420",
      "rank": 114,
      "size": "S",
      "importance": "high",
      "score": 76,
      "condition": "ok",
      "dependsOn": [],
      "why": "npx @overdeck/core on native Windows serves 404 for every page: static root is built from a URL path",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4418",
      "rank": 116,
      "size": "S",
      "importance": "high",
      "score": 76,
      "condition": "ok",
      "dependsOn": [],
      "why": "vault join fails on native Windows: core.autocrlf=true rewrites the VAULT-FORMAT marker; blocks Windows continue flow",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3040",
      "rank": 117,
      "size": "S",
      "importance": "critical",
      "score": 82,
      "condition": "ok",
      "dependsOn": [],
      "why": "pan strike is monorepo-shaped end to end and fails immediately on polyrepo projects; same defect as PAN-3708.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1618",
      "rank": 119,
      "size": "S",
      "importance": "high",
      "score": 81,
      "condition": "ok",
      "dependsOn": [],
      "why": "Substrate: work-spawn docker-health gate has no autonomous recovery",
      "rationale": "Work-spawn docker-health gate has no autonomous recovery — proposed work cannot auto-start when docker is briefly unhealthy.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3916",
      "rank": 120,
      "size": "M",
      "importance": "high",
      "score": 78,
      "condition": "ok",
      "dependsOn": [],
      "why": "Session pointers go stale after rollover + crash recovery; issue view and pan tell confirmation track a dead transcript",
      "rationale": "Every path that starts a new Claude session for an existing agent must repoint session.id and state.json; today the operator loses their own conversation and pan tell reports false non-delivery.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3900",
      "rank": 121,
      "size": "S",
      "importance": "high",
      "score": 78,
      "condition": "ok",
      "dependsOn": [],
      "why": "Docker bridge pool exhausted by orphaned workspace networks; pan start fails; bridge-pool patrol only warns",
      "rationale": "patrolDockerBridgePool survives the cut but is read-only; reclaiming unattached compose networks and calling docker teardown from every worktree-removal shape stops pan start from failing outright.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3793",
      "rank": 122,
      "size": "S",
      "importance": "high",
      "score": 76,
      "condition": "ok",
      "dependsOn": [],
      "why": "resolveIssuePullRequestRef probes only feature/ and strike/ names, so close-out cannot find a merged PR on a descriptive branch",
      "rationale": "New this pass. PAN-3790 merged cleanly from feature/muse-harness with green CI and a successful deploy, and pan close still reported row 4 missing because neither conventional branch existed; rows 1-3 then could not settle and rows 6/8 lost their merge anchor. Supervised work increasingly uses descriptive branches, so this will recur. The fix is contained: teach the canonical resolver to honour an explicit issue-record PR reference with linked-PR lookup as fallback.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2333",
      "rank": 125,
      "size": "M",
      "importance": "high",
      "score": 81,
      "condition": "ok",
      "dependsOn": [],
      "why": "feat: handle codex weekly-quota exhaustion gracefully",
      "rationale": "Codex weekly-quota exhaustion has no graceful handling — needs resource alert + downshift/dismiss policy.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5705",
      "rank": 125,
      "size": "S",
      "importance": "high",
      "score": 62,
      "condition": "ok",
      "dependsOn": [],
      "why": "AI status review passes its prompt via exec input, which async exec ignores; every review waits 120 s and falls back to the template.",
      "rationale": "New bug found in the PAN-5694 review. The substrate label sets a high floor, but the impact is one dashboard feature that degrades to a static fallback, so it ranks below pipeline blockers. It touches the same code as PAN-5704 and should be fixed alongside it.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4184",
      "rank": 126,
      "size": "S",
      "importance": "high",
      "score": 81,
      "condition": "needs-refinement",
      "dependsOn": [],
      "why": "--no-deacon on the host port is refused as a peer after the old server stops, so the escape hatch may leave no dashboard; fix unpicked",
      "rationale": "New issue, placed at free rank 118 beside PAN-3899 (rank 99) on the same restart/boot-gate surface: needs-refinement because the premise is unverified (\"very likely\"), the fix is an undecided two-option choice (support a Deacon-off primary vs refuse --no-deacon up front and correct the skill), and the body bundles a second defect (pan restart --now dropping a running reload's gate flags).",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2763",
      "rank": 128,
      "size": "S",
      "importance": "high",
      "score": 80,
      "condition": "ok",
      "dependsOn": [],
      "why": "Workspace node_modules is symlinked to the primary repo, breaking test resolution",
      "rationale": "Workspace node_modules is symlinked to the primary repo — the forbidden pattern CLAUDE.md bans; breaks test resolution.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3579",
      "rank": 128,
      "size": "M",
      "importance": "high",
      "score": 80,
      "condition": "ok",
      "dependsOn": [],
      "why": "Workspace page Pull/Run/Open and palette activate send no CSRF token, so they 403 now; ~20 more bare-header mutations at risk.",
      "rationale": "Raised from 191: a 2026-11-19 comment found live breakage, not just latent risk. WorkspaceActionBand Pull, Save run command, Run and Files/Editor open hit CSRF-guarded workspace-registry routes without the token, and CommandPalette activate sends no headers, so core workspace-page actions fail for cookie sessions today.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4453",
      "rank": 131,
      "size": "XS",
      "importance": "high",
      "score": 72,
      "condition": "ok",
      "dependsOn": [],
      "why": "runtimes/codex.ts uses homedir() not OVERDECK_HOME; isolated homes write thread ids into the real ~/.overdeck",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2106",
      "rank": 132,
      "size": "S",
      "importance": "high",
      "score": 80,
      "condition": "ok",
      "dependsOn": [],
      "why": "pan strike workspace setup leaves broken partial workspace + false 'spawned' success (git-lock race)",
      "rationale": "pan strike workspace setup leaves a broken partial workspace + false spawned success on a git-lock race.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6398",
      "rank": 133,
      "size": "M",
      "importance": "medium",
      "score": 56,
      "condition": "ok",
      "dependsOn": [
        "PAN-6394",
        "PAN-6395"
      ],
      "why": "Add to order book on an epic builds the book from its sub-tree in build order, conflict zones chained, with a preview first.",
      "rationale": "Child of PAN-6393 that needs both the v2 schema (PAN-6394) and the pickup verdict (PAN-6395); useful operator tooling, ranked after them.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6396",
      "rank": 134,
      "size": "L",
      "importance": "medium",
      "score": 54,
      "condition": "ok",
      "dependsOn": [
        "PAN-6395"
      ],
      "why": "Backlog page redesign (mockup first): pipeline-first rows with one pickup reason each, focus graph, in-place dependency edits.",
      "rationale": "Child of PAN-6393 that renders the pickup verdict from PAN-6395; it needs an approved mockup before code, so it sits after the logic children.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6397",
      "rank": 135,
      "size": "M",
      "importance": "medium",
      "score": 50,
      "condition": "ok",
      "dependsOn": [
        "PAN-6396"
      ],
      "why": "Project Home shows the shared backlog view under the pipeline, sortable and clickable; reuses the PAN-6396 component.",
      "rationale": "Last child of PAN-6393; it reuses the component PAN-6396 builds and must not run in parallel with it.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2680",
      "rank": 136,
      "size": "M",
      "importance": "high",
      "score": 80,
      "condition": "ok",
      "dependsOn": [],
      "why": "pan close: Docker teardown silently skips a running stack in multi-repo projects (MYN), aborting close-out",
      "rationale": "pan close Docker teardown silently skips a running stack in multi-repo projects, aborting close-out.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4419",
      "rank": 137,
      "size": "S",
      "importance": "high",
      "score": 72,
      "condition": "ok",
      "dependsOn": [
        "PAN-4418"
      ],
      "why": "pan vault resume cannot spawn claude on native Windows (ENOENT, needs shell/.cmd resolution); --no-launch works",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3734",
      "rank": 138,
      "size": "S",
      "importance": "high",
      "score": 80,
      "condition": "ok",
      "dependsOn": [],
      "why": "Completed swarm slot reuse can start a new item from a stale polyrepo branch — silent wrong-parent work.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3621",
      "rank": 139,
      "size": "M",
      "importance": "high",
      "score": 80,
      "condition": "ok",
      "dependsOn": [],
      "why": "pan start intermittently dies resolving a chunk graph spliced across two builds — importer from primary dist, path in the live generation.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3555",
      "rank": 140,
      "size": "S",
      "importance": "high",
      "score": 80,
      "condition": "ok",
      "dependsOn": [],
      "why": "pan start without --fresh silently abandoned an intact 7.5MB warm session, violating the warm-by-default contract.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6027",
      "rank": 140,
      "size": "S",
      "importance": "medium",
      "score": 54,
      "condition": "ok",
      "dependsOn": [],
      "why": "Handoff document records the installed package dir as the source cwd instead of the conversation's project directory.",
      "rationale": "New issue: handoff documents carry a wrong working directory on global npm installs, misleading the successor; needs a check of where the path comes from.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6072",
      "rank": 140,
      "size": "M",
      "importance": "medium",
      "score": 55,
      "condition": "needs-refinement",
      "dependsOn": [],
      "why": "deriveState calls a live planner or planning-only commits 'working', filling Work lane and in-flight slots; contract decision needed.",
      "rationale": "New issue split from PAN-6067. It changes the derived-state contract and in-flight slot counting, and the body leaves the rule open, so it needs a decision before work.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3498",
      "rank": 141,
      "size": "S",
      "importance": "high",
      "score": 80,
      "condition": "ok",
      "dependsOn": [],
      "why": "write-sequence pins in-pipeline ranks without renumbering, so the persisted sequence carries duplicate ranks and gaps.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3496",
      "rank": 142,
      "size": "XS",
      "importance": "high",
      "score": 80,
      "condition": "ok",
      "dependsOn": [],
      "why": "A review convoy member blocked on an operator AskUserQuestion about review depth; review agents must decide and record, not ask.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3081",
      "rank": 143,
      "size": "S",
      "importance": "high",
      "score": 80,
      "condition": "ok",
      "dependsOn": [],
      "why": "The agent git guard is PATH-based and an agent stripped it unprompted to get past a false block; a control the agent can remove isn't one.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2627",
      "rank": 144,
      "size": "S",
      "importance": "high",
      "score": 79,
      "condition": "ok",
      "dependsOn": [],
      "why": "Linear poller is blind after cycle rollover",
      "rationale": "Linear poller is blind after cycle rollover — active-cycle filter returns 0 issues.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6348",
      "rank": 145,
      "size": "S",
      "importance": "medium",
      "score": 54,
      "condition": "ok",
      "dependsOn": [],
      "why": "Handoff mode refuses non-git cwds though summary fork works there, and the 400 is neither logged nor shown in the dashboard.",
      "rationale": "New bug: agent-authored handoff is unusable for conversations in plain folders and fails silently; ranked beside PAN-6027, a similar handoff cwd bug.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2165",
      "rank": 146,
      "size": "XS",
      "importance": "high",
      "score": 79,
      "condition": "ok",
      "dependsOn": [],
      "why": "pan close: close-issue phase reports success but leaves issue OPEN / wrong labels (remove-label aborts on absent label; no-vBRIEF trans…",
      "rationale": "pan close close-issue phase reports success but leaves the issue OPEN / wrong labels.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2905",
      "rank": 147,
      "size": "S",
      "importance": "high",
      "score": 79,
      "condition": "ok",
      "dependsOn": [],
      "why": "Dashboard steady-state CPU ~50% keeps API responses at 0.5-1.5s",
      "rationale": "Dashboard steady-state ~50% CPU keeps API responses at 0.5-1.5s — a residual burner profile and fix.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2379",
      "rank": 149,
      "size": "S",
      "importance": "high",
      "score": 79,
      "condition": "ok",
      "dependsOn": [],
      "why": "dependency install is warn-only + 60s timeout → false verify failures against empty node_modules (blocks swarm convergence)",
      "rationale": "Verify-gate dependency install is warn-only + 60s timeout, producing false verify failures against empty node_modules.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6557",
      "rank": 150,
      "size": "M",
      "importance": "medium",
      "score": 58,
      "condition": "ok",
      "dependsOn": [],
      "why": "Home Get set up card hands out pan install commands; should install Herdr (and tmux via Homebrew) itself as a server job.",
      "rationale": "New onboarding issue that brings the setup card in line with the rule that Overdeck installs what a feature needs; first-run friction on macOS justifies a mid-backlog rank above routine polish.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6582",
      "rank": 150,
      "size": "L",
      "importance": "medium",
      "score": 54,
      "condition": "ok",
      "dependsOn": [],
      "why": "Burn down src/dashboard/server wall-clock waits (82 files, 202 lines) to eventually()/fake timers. After PAN-6580.",
      "rationale": "Rank unchanged; its dependency PAN-6580 merged (PR #6590) on 2026-12-14, so the dependsOn link was removed. New follow-up of PAN-6580: ratchet burn-down of real-time waits in dashboard server tests. Same reasoning and tier as PAN-6583.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6583",
      "rank": 150,
      "size": "L",
      "importance": "medium",
      "score": 54,
      "condition": "ok",
      "dependsOn": [],
      "why": "Burn down src/lib wall-clock waits (81 files, 209 lines) to eventually()/fake timers; lowers CI flake risk. After PAN-6580.",
      "rationale": "Rank unchanged; its dependency PAN-6580 merged (PR #6590) on 2026-12-14, so the dependsOn link was removed. New follow-up of PAN-6580: a mechanical ratchet burn-down of real-time waits in src/lib tests. Useful flake prevention but broad and low urgency, so it sits in the medium tier below the two targeted flake fixes PAN-6586 and PAN-6587.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6584",
      "rank": 150,
      "size": "L",
      "importance": "medium",
      "score": 52,
      "condition": "ok",
      "dependsOn": [],
      "why": "Burn down tests/ wall-clock waits (90 files, 190 lines) to eventually()/fake timers. After PAN-6580.",
      "rationale": "Rank unchanged; its dependency PAN-6580 merged (PR #6590) on 2026-12-14, so the dependsOn link was removed. New follow-up of PAN-6580: ratchet burn-down of real-time waits under tests/. Same reasoning and tier as PAN-6583.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6610",
      "rank": 150,
      "size": "M",
      "importance": "medium",
      "score": 60,
      "condition": "ok",
      "dependsOn": [],
      "why": "Browser Back skips the opener after a browser pane opens; push one entry per user navigation and restore panes on Back/Forward.",
      "rationale": "New at rank 150 because broken browser history disrupts everyday conversation navigation, with a clear reproduction and bounded acceptance tests.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6612",
      "rank": 150,
      "size": "M",
      "importance": "medium",
      "score": 58,
      "condition": "ok",
      "dependsOn": [],
      "why": "Restore the activity feed beside every view, with saved width and a mobile drawer, so operators can watch work while conversing.",
      "rationale": "New at rank 150 because restoring the existing activity panel recovers operator visibility across views without rebuilding the feed itself.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4302",
      "rank": 153,
      "size": "M",
      "importance": "high",
      "score": 72,
      "condition": "ok",
      "dependsOn": [],
      "why": "~19 files exec gh directly, bypassing runGh: spend is unattributed and keeps hitting GitHub during quota pause. Follow-up to PAN-4291",
      "rationale": "New follow-up split out of PAN-4291 (in pipeline at rank 2): it migrates the remaining direct gh callers to runGh so the quota ledger attributes spend and non-essential callers respect quota pauses. The file list and grep-based ACs are concrete, so condition is ok; it ranks just after PAN-2259 (GraphQL quota burn) because it completes the same quota-hardening line and needs PAN-4291 to land first.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2080",
      "rank": 154,
      "size": "M",
      "importance": "high",
      "score": 78,
      "condition": "needs-refinement",
      "dependsOn": [
        "PAN-2079"
      ],
      "why": "External transports (email/Slack/push/TTS) still plausible; its stated dependency on the PAN-2079 Inbox spine is undercut by boot…",
      "rationale": "Triage: the idea survives but its dependency on the PAN-2079 spine (built atop boot reconciliation) is substantially undercut. Parent epic PAN-2075 is closed, so the contains edge is dropped. Rank held.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5048",
      "rank": 155,
      "size": "M",
      "importance": "high",
      "score": 76,
      "condition": "ok",
      "dependsOn": [],
      "why": "Needs-you drops an unanswered AskUserQuestion seconds after its phone push; the phone shows 'already answered' with no card.",
      "rationale": "The phone app's core job is answering pending questions, and this makes the push lead nowhere. Likely shares a cause with PAN-5028 (pending state cleared after the PAN-1520 deny hook).",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6588",
      "rank": 155,
      "size": "M",
      "importance": "medium",
      "score": 52,
      "condition": "ok",
      "dependsOn": [],
      "why": "Triage tests the CI headroom reporter flags at ratio >=0.40; waits for PAN-6580 merge plus ten main CI runs of data.",
      "rationale": "Rank unchanged; its dependency PAN-6580 merged (PR #6590) on 2026-12-14, so the dependsOn link was removed. New follow-up of PAN-6580. Time-gated: it needs ten main CI runs of headroom-reporter output after PAN-6580 merges, so it ranks below the conversion clusters.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1436",
      "rank": 156,
      "size": "S",
      "importance": "high",
      "score": 78,
      "condition": "ok",
      "dependsOn": [],
      "why": "PAN-1419 follow-up: stale stopped-agent zombies still pollute dashboard list",
      "rationale": "Stale stopped-agent zombies pollute the dashboard list — must be excluded from reconciliation resume candidates.",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-3535",
      "rank": 159,
      "size": "S",
      "importance": "high",
      "score": 78,
      "condition": "ok",
      "dependsOn": [],
      "why": "The drain/resume hold is re-derived from the caller's env each boot, so any restart from a clean shell silently drops it.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6585",
      "rank": 160,
      "size": "M",
      "importance": "medium",
      "score": 46,
      "condition": "ok",
      "dependsOn": [],
      "why": "Replace wall-clock budgets in 4 browser e2e/playwright specs (60 lines) or mark them wall-clock-ok. After PAN-6580.",
      "rationale": "Rank unchanged; its dependency PAN-6580 merged (PR #6590) on 2026-12-14, so the dependsOn link was removed. New follow-up of PAN-6580 for browser-driven specs, which may keep Playwright-native waits; smaller and less flake-prone than the unit clusters, so slightly lower.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6589",
      "rank": 160,
      "size": "S",
      "importance": "medium",
      "score": 48,
      "condition": "ok",
      "dependsOn": [],
      "why": "Decide CI shard maxWorkers and tmpfs temp dirs from PSI data; waits for PAN-6580 merge plus ten main CI runs.",
      "rationale": "Rank unchanged; its dependency PAN-6580 merged (PR #6590) on 2026-12-14, so the dependsOn link was removed. New follow-up of PAN-6580. Time-gated on ten main runs of PSI data and may close with no change, so it ranks at the end of this cluster.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3325",
      "rank": 162,
      "size": "S",
      "importance": "high",
      "score": 78,
      "condition": "ok",
      "dependsOn": [],
      "why": "A fresh workspace ships an empty-but-present node_modules, so tooling silently resolves the parent repo's deps and gates go false-green.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3270",
      "rank": 165,
      "size": "S",
      "importance": "high",
      "score": 78,
      "condition": "ok",
      "dependsOn": [],
      "why": "New workspaces arrive with empty node_modules and bun off the agent shell PATH, so the documented bun install remedy fails.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4487",
      "rank": 166,
      "size": "XS",
      "importance": "high",
      "score": 74,
      "condition": "ok",
      "dependsOn": [],
      "why": "cleanAgentState whitelist drops foreman, modelSpawnKey, workspaceId on every state.json write; add fields + round-trip test",
      "rationale": "New issue with a precise root cause and a one-line fix plus a named test. The whitelist silently discards three AgentState fields, so the MODEL inspector always shows a fallback spawn key and foreman ownership is lost on the first save. It touches the same whitelist PAN-4253 extends, so landing it first avoids a conflict and gives that slice a tested pattern.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3257",
      "rank": 167,
      "size": "S",
      "importance": "high",
      "score": 78,
      "condition": "ok",
      "dependsOn": [],
      "why": "Crash-resume leaves a stale PTY socket and drops supervisorEnabled from state.json, so every supervisor delivery fails afterwards.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3129",
      "rank": 168,
      "size": "M",
      "importance": "high",
      "score": 78,
      "condition": "ok",
      "dependsOn": [],
      "why": "No symlink/TOCTOU containment on canonical writes under agent-controlled paths; a planted symlink redirects a server-side write.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4349",
      "rank": 170,
      "size": "S",
      "importance": "high",
      "score": 72,
      "condition": "ok",
      "dependsOn": [],
      "why": "Agent-side GitHub reads prefer REST over GraphQL gh --json until PAN-4302 meters callers; protects the hourly quota",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3062",
      "rank": 171,
      "size": "M",
      "importance": "high",
      "score": 78,
      "condition": "ok",
      "dependsOn": [],
      "why": "The shared primary main worktree stacks several sessions' commits, so whoever pushes next ships everyone else's unverified work.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3048",
      "rank": 172,
      "size": "XS",
      "importance": "high",
      "score": 78,
      "condition": "needs-refinement",
      "dependsOn": [],
      "why": "Pipeline auto-commit lands Overdeck's own .pan/drafts PRD into product feature branches; the exclusion list is duplicated and has drifted.",
      "rationale": "Triage: the old auto-committer is gone; verify .pan/drafts exclusion drift against whatever now commits .pan/ artifacts to feature branches (see PAN-3935 for the post-cut promotion bug). Rank held.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3032",
      "rank": 173,
      "size": "S",
      "importance": "high",
      "score": 78,
      "condition": "ok",
      "dependsOn": [],
      "why": "Rebuild composes under overdeck-feature- while Traefik labels name myn-feature- devnet, and traefik attaches are runtime-only.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3902",
      "rank": 175,
      "size": "S",
      "importance": "high",
      "score": 74,
      "condition": "ok",
      "dependsOn": [],
      "why": "Verification gates inherit OVERDECK_* env from the dashboard, so host boot state (e.g. OVERDECK_NO_RESUME) can red any branch",
      "rationale": "Gate subprocesses must run with a scrubbed OVERDECK_* env; otherwise host state produces non-reproducible reds that look like flakes.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4629",
      "rank": 176,
      "size": "M",
      "importance": "high",
      "score": 72,
      "condition": "ok",
      "dependsOn": [],
      "why": "Fresh npx machine cannot pan start: no gh auth token fallback for the GitHub tracker, and registration derives the wrong issue prefix.",
      "rationale": "New issue: on a fresh npx install with gh logged in, pan start fails with Tracker not configured, and project registration picked OVERDECK instead of PAN. Both block first-run onboarding outright; causes are verified and the acceptance tests are concrete.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4577",
      "rank": 178,
      "size": "M",
      "importance": "high",
      "score": 70,
      "condition": "ok",
      "dependsOn": [],
      "why": "Operator's facts didn't follow them to a new Mac: no importer for Claude auto-memory. PAN-3957 merged, so W9-W11 are unblocked.",
      "rationale": "A 2026-10-25 field report shows the operator's Claude auto-memory facts stayed on the original machine when they set up a new Mac with npx, because this importer does not exist yet. That is live operator pain on the multi-machine onboarding path, next to PAN-4629 and PAN-4628, so it moves from 668 to 172 and from medium to high. Its blocker PAN-3957 closed as completed, so the work is unblocked.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3307",
      "rank": 179,
      "size": "XS",
      "importance": "high",
      "score": 62,
      "condition": "ok",
      "dependsOn": [],
      "why": "commitlint scope-enum lists 11 scopes, 14 real ones are missing, and it still names the removed beads scope — trains everyone to ignore it.",
      "rationale": "Re-ranked up. It carries the substrate-improvement label, which the ranking rules floor at high importance regardless of how small the change reads. The substance is modest — a stale commitlint scope-enum — but it warns on the majority of legitimate commits and trains every agent to ignore commitlint output, which quietly disarms a gate.",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-2642",
      "rank": 181,
      "size": "XL",
      "importance": "high",
      "score": 77,
      "condition": "ok",
      "dependsOn": [],
      "why": "Cost strategy: waste detection over budget policing",
      "rationale": "Epic — cost strategy: retire invented limits, land the progress-aware breaker, make dollars honest. Ranked by aggregate child impact; the breaker is the one real guard.",
      "gate": "blocked",
      "planning": "skip",
      "isEpic": true
    },
    {
      "issue": "PAN-1868",
      "rank": 182,
      "size": "XS",
      "importance": "high",
      "score": 77,
      "condition": "ok",
      "dependsOn": [],
      "why": "Cost-bleed circuit breaker: progress-aware, always-on guard against runaway agent spend",
      "rationale": "Cost-bleed circuit breaker — progress-aware, always-on guard against runaway spend; the one real guard the epic authorizes. Updated since the prior run (comment/label activity); body substance unchanged, rank held. Note: its costBleedMonitor is described as a deacon patrol — deacon-lite is the new home. Blocker PAN-2466 closed since the prior run; dependsOn pruned.",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-4847",
      "rank": 183,
      "size": "S",
      "importance": "high",
      "score": 76,
      "condition": "ok",
      "dependsOn": [],
      "why": "Remote reap silently skips review request when a background writer dirties a tracked file; pipeline stalls at PR-open.",
      "rationale": "New issue placed in the open rank-177 slot: a silent pipeline stall (review never requested after Fly reap) that also blocks PAN-4696 FR-2; root cause is an unidentified background writer of .overdeck/context/codebase/concerns.md plus an over-strict porcelain dirty check in requestReviewThroughRoute.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1042",
      "rank": 184,
      "size": "S",
      "importance": "high",
      "score": 77,
      "condition": "ok",
      "dependsOn": [],
      "why": "cost_events retention: 14 months of granular rows accumulating with ad-hoc partial deletions",
      "rationale": "cost_events retention — 14 months of granular rows accumulating with no policy; DB bloat.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4844",
      "rank": 185,
      "size": "S",
      "importance": "medium",
      "score": 58,
      "condition": "ok",
      "dependsOn": [],
      "why": "Claude Code parser prices glm-*/qwen3* as Sonnet 4, ohmypi prices DashScope at $0; route both to custom rows.",
      "rationale": "New cost bug found while planning PAN-4827: two parsers mis-route GLM and Qwen models, so cost reports are wrong for those sessions. It is small, self-contained and independent, so it takes the free rank 179 near PAN-4827.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3775",
      "rank": 189,
      "size": "S",
      "importance": "high",
      "score": 76,
      "condition": "ok",
      "dependsOn": [],
      "why": "makeDbLive opens overdeck.db unmigrated; zero-table db poisons a vitest worker home and breaks later read-only audits.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3652",
      "rank": 190,
      "size": "XS",
      "importance": "high",
      "score": 76,
      "condition": "ok",
      "dependsOn": [],
      "why": "No workflow_dispatch on ci.yml / state-plane-branches.yml, so an unverified main tip can never be verified and DoD row 6 blocks close-out.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3463",
      "rank": 193,
      "size": "S",
      "importance": "high",
      "score": 76,
      "condition": "ok",
      "dependsOn": [],
      "why": "A legitimate empty-diff slot outcome can never pass item verify, so the slot wedges and blocks dispatch of remaining items forever.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3460",
      "rank": 194,
      "size": "S",
      "importance": "high",
      "score": 76,
      "condition": "ok",
      "dependsOn": [],
      "why": "Per-item verify_commands that run the whole root suite make slot merge gates load-fragile and hold a patrol in flight for ~17 minutes.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3454",
      "rank": 195,
      "size": "M",
      "importance": "high",
      "score": 76,
      "condition": "ok",
      "dependsOn": [],
      "why": "Cost hook rescans fork-copied parent history from byte 0 under the reviewer's id — fabricated cache-miss warnings and double-billed spend.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3306",
      "rank": 197,
      "size": "S",
      "importance": "high",
      "score": 76,
      "condition": "ok",
      "dependsOn": [],
      "why": "Three layers disagree on how a strike rebases: the prompt instructs it, the launcher guard blocks it, sync-main resolves the wrong worktree.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3297",
      "rank": 198,
      "size": "S",
      "importance": "high",
      "score": 76,
      "condition": "ok",
      "dependsOn": [],
      "why": "After a dashboard restart, delivery calls a healthy agent a zombie while resume calls it healthy; both classifiers can't be right.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3274",
      "rank": 199,
      "size": "S",
      "importance": "high",
      "score": 76,
      "condition": "needs-refinement",
      "dependsOn": [],
      "why": "A test-role agent spawned and never ran a turn, holding an approved CI-green issue out of the merge gate behind a stale failed verdict.",
      "rationale": "Triage: a never-run test-role agent stranding its issue may still occur; verify against current test-dispatch/merge-gate. Rank held.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5488",
      "rank": 200,
      "size": "S",
      "importance": "high",
      "score": 72,
      "condition": "ok",
      "dependsOn": [],
      "why": "Plan dialog header Stop completes planning while footer Stop aborts to Todo; same label, opposite outcomes.",
      "rationale": "New UX bug where a user who means to cancel accepts an unfinalized plan instead; placed in the high band with small, well-located fixes.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5544",
      "rank": 200,
      "size": "S",
      "importance": "high",
      "score": 68,
      "condition": "ok",
      "dependsOn": [],
      "why": "Flywheel author/assignee rail hardcodes login eltmon in skill, role and vision; non-maintainer installs skip or ungate issues.",
      "rationale": "New issue. The Flywheel's default-deny security rail only holds for the maintainer, so every other operator's loop either skips their own issues or acts ungated; the fix (render the operator's forge login at sync or read it from flywheel status) is small and well-scoped, so it ranks with the other Flywheel correctness work near PAN-4365.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6611",
      "rank": 200,
      "size": "M",
      "importance": "medium",
      "score": 55,
      "condition": "ok",
      "dependsOn": [],
      "why": "Indent and link conversation successors clearly; add persistent detach actions while preserving transcript and origin history.",
      "rationale": "New at rank 200 because successor clarity and safe detach actions improve conversation management, while pipeline blockers have greater shipping impact.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5548",
      "rank": 201,
      "size": "XS",
      "importance": "high",
      "score": 66,
      "condition": "ok",
      "dependsOn": [],
      "why": "CodeRabbit follow-up issues hard-code assignee eltmon; other operators' Flywheel gate never passes them. Sibling of PAN-5544.",
      "rationale": "New: same hard-coded-operator defect as PAN-5544 (rank 200) in advisory-followup.ts; small fix that makes CodeRabbit follow-ups work for non-maintainer installs, so it sits right after its sibling.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4342",
      "rank": 203,
      "size": "M",
      "importance": "medium",
      "score": 64,
      "condition": "ok",
      "dependsOn": [],
      "why": "Re-review rounds resume every lane on its own round-1 findings; give each round one fresh critic lane (Deft method)",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3174",
      "rank": 204,
      "size": "S",
      "importance": "high",
      "score": 76,
      "condition": "ok",
      "dependsOn": [],
      "why": "Polyrepo UAT stacks 504: Traefik labels carry the old myn- prefix, Traefik isn't on the overdeck-* devnet, and the fe port is wrong.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5674",
      "rank": 205,
      "size": "S",
      "importance": "medium",
      "score": 58,
      "condition": "ok",
      "dependsOn": [],
      "why": "Chat renderer skips inlineCode, so backtick file paths never become chips; link inline code whose whole text is an existing path.",
      "rationale": "Self-contained chat usability fix with a clear cause (ChatMarkdown TEXT_LINK_SKIP_NODE_TYPES) and testable criteria.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6089",
      "rank": 205,
      "size": "S",
      "importance": "medium",
      "score": 46,
      "condition": "needs-refinement",
      "dependsOn": [],
      "why": "4 minor CodeRabbit findings on merged PR #6085; items 1 and 2 overlap PAN-6088 (slot reset race, Docker-read docs). Dedupe first.",
      "rationale": "New CodeRabbit relay on the PAN-6066 PR: four minor findings, two of which duplicate PAN-6088 items, so it needs deduping against PAN-6088 before pickup.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6175",
      "rank": 205,
      "size": "S",
      "importance": "medium",
      "score": 50,
      "condition": "ok",
      "dependsOn": [],
      "why": "9 CodeRabbit findings on merged PAN-6151 PR #6167; 1 Major: a failed checkpoint batch diff makes every retained turn look unchanged.",
      "rationale": "New auto-filed CodeRabbit follow-up; placed with other medium follow-ups since one Major checkpoint finding is real but the rest are minor/docs.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6184",
      "rank": 205,
      "size": "M",
      "importance": "medium",
      "score": 52,
      "condition": "ok",
      "dependsOn": [],
      "why": "10 minor CodeRabbit findings on merged PAN-6174 PR #6183; failed bulk pane read reports live agents exited, git errors fail agent list.",
      "rationale": "New CodeRabbit follow-up to the merged spawn-storm fix; two findings can misreport live agents or fail the agents listing, so it sits beside PAN-6175 at rank 205.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6234",
      "rank": 205,
      "size": "S",
      "importance": "medium",
      "score": 48,
      "condition": "ok",
      "dependsOn": [],
      "why": "CodeRabbit follow-up for merged PAN-6219 (PR #6229): 5 Minor findings in the browser dashboard hand-off; fix or close each.",
      "rationale": "New advisory CodeRabbit follow-up with five Minor findings; placed in the medium band with the other recent CodeRabbit follow-ups.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6268",
      "rank": 205,
      "size": "M",
      "importance": "medium",
      "score": 54,
      "condition": "ok",
      "dependsOn": [],
      "why": "10 Major CodeRabbit findings on merged PAN-6041 P5 annotations: notes lost on Stop/Resume or scheduled sends, Send hijacks Enter.",
      "rationale": "New auto-filed CodeRabbit follow-up on the just-merged browser P5 delivery; all ten are Major frontend data-loss and key-handling findings, so it sits at the top of the medium follow-up band.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6274",
      "rank": 205,
      "size": "M",
      "importance": "medium",
      "score": 48,
      "condition": "ok",
      "dependsOn": [],
      "why": "18 Minor CodeRabbit findings on merged PAN-6239 Skills panel (PR #6273): issue-scope writes, ownership check, stale skill state.",
      "rationale": "New auto-filed CodeRabbit follow-up on the just-merged Skills button work; all findings are Minor, but several are real scope and stale-state bugs, so it joins the medium follow-up band at rank 205.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6277",
      "rank": 205,
      "size": "S",
      "importance": "medium",
      "score": 46,
      "condition": "ok",
      "dependsOn": [],
      "why": "10 Minor CodeRabbit findings on merged PAN-6049 DevTools dock (PR #6275): Design Mode key capture, stale caches, Inspect expiry.",
      "rationale": "New auto-filed CodeRabbit follow-up on the just-merged browser P13 DevTools work; all ten findings are Minor, so it joins the medium follow-up band at rank 205.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6355",
      "rank": 205,
      "size": "S",
      "importance": "medium",
      "score": 52,
      "condition": "ok",
      "dependsOn": [],
      "why": "4 minor CodeRabbit findings on the account-switch banner: a failed liveness or sign-in read can clear failures or drop queued moves.",
      "rationale": "PAN-6352 merged and closed, so its dependency is gone; rank held at 205 at the top of the fresh medium CodeRabbit follow-ups, since a failed scan read as empty can still clear the banner.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6411",
      "rank": 205,
      "size": "M",
      "importance": "medium",
      "score": 52,
      "condition": "ok",
      "dependsOn": [],
      "why": "17 CodeRabbit findings (6 Major) on merged PAN-6390 wiki skill: secret redaction gaps across chunks and raw/ copies, scaffold overwrite.",
      "rationale": "New follow-up filed after PAN-6390 merged; the Major redaction findings matter before PAN-6400 ingests more sources, so it joins the mid-tier follow-up band.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6547",
      "rank": 205,
      "size": "M",
      "importance": "medium",
      "score": 54,
      "condition": "ok",
      "dependsOn": [],
      "why": "15 CodeRabbit findings (6 Major) on merged PAN-6149 Linear replies: questions lost on failed delivery, wrong model, relay settlement.",
      "rationale": "New CodeRabbit follow-up on the merged Linear agent replies work (PAN-6149); ranked with other medium follow-ups because six Major findings can drop answers or misreport delivery, but the feature is not substrate.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6559",
      "rank": 205,
      "size": "S",
      "importance": "medium",
      "score": 52,
      "condition": "ok",
      "dependsOn": [],
      "why": "CodeRabbit follow-up on merged PAN-6522: 2 Major findings (cache keys, feedback store migration on project key change).",
      "rationale": "New CodeRabbit follow-up ranked beside similar follow-ups; the feedback-store migration finding is a real data-loss risk on project key changes, so it sits slightly above the Minor-only follow-ups.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4365",
      "rank": 206,
      "size": "S",
      "importance": "medium",
      "score": 64,
      "condition": "ok",
      "dependsOn": [],
      "why": "Stale defaults: workhorses.expensive is Opus 4.8 and the flywheel role is a literal that ignores the slot; evals now unblocked",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5922",
      "rank": 207,
      "size": "M",
      "importance": "medium",
      "score": 60,
      "condition": "ok",
      "dependsOn": [],
      "why": "Disk vital and Needs-you alert share 85%/95% thresholds and the Disk breakdown as one measurer; alert missed a 98%-full disk.",
      "rationale": "Both blockers (PAN-5839 disk vitals, PAN-5846 disk breakdown) merged 2026-12-03, so this alert fix for a missed 98%-full disk is now startable.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5897",
      "rank": 208,
      "size": "M",
      "importance": "medium",
      "score": 58,
      "condition": "ok",
      "dependsOn": [],
      "why": "Resources Capacity strip: five tiles, 'unavailable' not 0, spawn gate 'N more agents'; fixes gate never showing SOFT/BLOCKED.",
      "rationale": "Its only blocker PAN-5839 merged 2026-12-03; it also fixes the spawn gate never showing SOFT/BLOCKED, so it moves up.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6180",
      "rank": 209,
      "size": "S",
      "importance": "medium",
      "score": 48,
      "condition": "ok",
      "dependsOn": [],
      "why": "3 CodeRabbit findings on merged PAN-6168 PR #6179; 1 Major: Home composer card can misplace slash and mention menus.",
      "rationale": "New auto-filed CodeRabbit follow-up; placed in an unused rank beside comparable medium follow-ups since the Major menu-placement finding is a real UI bug and the two Minors are layout overflow.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6376",
      "rank": 210,
      "size": "S",
      "importance": "medium",
      "score": 48,
      "condition": "ok",
      "dependsOn": [],
      "why": "Bots page and Connect a bot show 'Grok through the xAI API' as a run-now option; both blockers (PAN-6367, PAN-6365) merged.",
      "rationale": "Rank raised from 217 to 210 because its last blocker, PAN-6365, merged in PR #6378, so it is now startable.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3508",
      "rank": 213,
      "size": "S",
      "importance": "high",
      "score": 74,
      "condition": "ok",
      "dependsOn": [],
      "why": "pan reload deletes the generation the global pan link points at, so the CLI vanishes mid-deploy for anyone invoking from elsewhere.",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-3303",
      "rank": 214,
      "size": "S",
      "importance": "high",
      "score": 74,
      "condition": "ok",
      "dependsOn": [],
      "why": "An empty registered-projects 200 is treated as authoritative, latching Command Deck at 'Unknown project' until a manual page reload.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4364",
      "rank": 215,
      "size": "S",
      "importance": "medium",
      "score": 62,
      "condition": "ok",
      "dependsOn": [],
      "why": "GPT-6 catalog: gpt-6-sol misclassed frontier and OpenAI tierModels still remap to GPT-5.6; prerequisites have closed",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3196",
      "rank": 216,
      "size": "S",
      "importance": "high",
      "score": 74,
      "condition": "ok",
      "dependsOn": [],
      "why": "Root-owned container residue makes close-out die on EACCES after passing every DoD row; same family as PAN-3570.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3186",
      "rank": 217,
      "size": "XS",
      "importance": "high",
      "score": 74,
      "condition": "ok",
      "dependsOn": [],
      "why": "One configured non-git member (auricle/infra) blanks pipeline membership for the whole project the resolver claims it can answer.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6377",
      "rank": 218,
      "size": "S",
      "importance": "medium",
      "score": 44,
      "condition": "ok",
      "dependsOn": [],
      "why": "Live bot-task checks (scheduled runs, large file fetch, Grok Bot posts a video) on the operator's screen; PAN-6366 merged.",
      "rationale": "Rank unchanged: blocker PAN-6366 closed as completed, so the checks can run now, but the lead conversation runs them on the operator's screen, not the Flywheel.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5517",
      "rank": 219,
      "size": "M",
      "importance": "medium",
      "score": 56,
      "condition": "ok",
      "dependsOn": [],
      "why": "Tiered Execution settings save supervisor, call-out and replay options nothing acts on; PlanCard toggle hits a route deleted in PAN-3917.",
      "rationale": "New: Settings promise behavior that does not run and a per-issue toggle calls a deleted route. The ask (wire or remove each setting) is concrete, so it sits beside comparable medium Settings work.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3179",
      "rank": 220,
      "size": "M",
      "importance": "high",
      "score": 74,
      "condition": "ok",
      "dependsOn": [],
      "why": "A UAT promote is complete at merge time with no production-reach check, so members read shipped while prod serves the old build.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3130",
      "rank": 221,
      "size": "S",
      "importance": "high",
      "score": 74,
      "condition": "ok",
      "dependsOn": [],
      "why": "Identifier-joined write paths have no containment assertion, so a crafted issue or agent id could redirect a canonical write.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3047",
      "rank": 222,
      "size": "XS",
      "importance": "high",
      "score": 74,
      "condition": "ok",
      "dependsOn": [],
      "why": "Strike-branch teardown uses --is-ancestor, which cannot see a squash merge, so all 96 strike/* branches survive as residue.",
      "rationale": "Rank held at 216. The blocker PAN-2828 closed as a duplicate of the already-fixed #2907, so the squash-aware containment check this issue was waiting on now exists and can simply be reused: verifyStrikeBranchMergedIntoMain (src/cli/commands/strike-merge-verification.ts:76) resolves merged-PR and content equivalence. The defect itself is unchanged and still live — localBranchMergedState at src/lib/lifecycle/teardown-workspace.ts:466 and the remote check at :529 both still gate on git merge-base --is-ancestor, which no squash merge can satisfy, so every strike branch is preserved as residue. It stays below the availability and merge-integrity tier because 96 stale branches are inert, but it is now an unblocked XS reuse rather than blocked work.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3046",
      "rank": 223,
      "size": "XS",
      "importance": "high",
      "score": 74,
      "condition": "ok",
      "dependsOn": [],
      "why": "pan exits with ERR_UNHANDLED_REJECTION when the PostHog shutdown flush times out, so callers read a successful merge handoff as failure.",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-1711",
      "rank": 224,
      "size": "S",
      "importance": "high",
      "score": 74,
      "condition": "ok",
      "dependsOn": [],
      "why": "Dashboard event-loop stalls under load force watchdog restarts; the root cause behind the PAN-3522 churn and the 0.5-1.5s API latencies.",
      "rationale": "Re-ranked up (prior rank 267, score 55). Since the last pass this became the root cause behind a whole cluster of new incidents — PAN-3522's watchdog restart-churn, PAN-2905's steady-state latency, and the PAN-3524 verification storm all present as event-loop starvation. The manifest also now flags it ready. Fixing the stalls removes the trigger for several downstream failures rather than one symptom.",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-3667",
      "rank": 225,
      "size": "M",
      "importance": "high",
      "score": 72,
      "condition": "ok",
      "dependsOn": [],
      "why": "CLIProxy has no cross-family remap, so every Anthropic-pinned subagent dies at spawn in a proxied session; stopgap is hand-written.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5435",
      "rank": 226,
      "size": "M",
      "importance": "medium",
      "score": 52,
      "condition": "ok",
      "dependsOn": [],
      "why": "React Compiler burn-down for app shell, pages, hooks, lib: 67 skips, 100 memo sites. Do first; hooks feed all groups. Unblocked.",
      "rationale": "PAN-4561 (React 19 + compiler) merged on 2026-11-16, so this first burn-down group is now buildable and moves into the parent's freed slot at 226.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5532",
      "rank": 226,
      "size": "S",
      "importance": "medium",
      "score": 52,
      "condition": "ok",
      "dependsOn": [],
      "why": "Six dashboard UI bugs where text or filters disagree with code: Experimental copy, Cycle filter, No PR chip, Merging label, palette.",
      "rationale": "New, self-contained UI correctness batch found while planning PAN-5474; ranked with other medium dashboard fixes because each item misleads the operator but none blocks the pipeline.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6019",
      "rank": 227,
      "size": "S",
      "importance": "medium",
      "score": 54,
      "condition": "ok",
      "dependsOn": [],
      "why": "Sonner Toaster ignores dashboard theme and permission toasts cover the composer and fire for the on-screen conversation.",
      "rationale": "New bug found while reviewing PAN-6014 with clear fixes and Playwright acceptance; small dashboard polish, so it sits with the other small mid-tier UI bugs.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5551",
      "rank": 228,
      "size": "S",
      "importance": "medium",
      "score": 54,
      "condition": "ok",
      "dependsOn": [],
      "why": "Emergency stop writes a flywheel pause nothing reads and its toast names a missing control; no CLI clears the Deacon freeze.",
      "rationale": "New: dead state plus a missing CLI clear path in the emergency-stop recovery flow; operator-facing safety control, ranked with the other medium dashboard-behaviour bugs.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5555",
      "rank": 229,
      "size": "S",
      "importance": "medium",
      "score": 52,
      "condition": "ok",
      "dependsOn": [],
      "why": "add-repo parses repo-groups.yaml by regex: block lists and hyphenated groups fail; auto-detect needs workspaces_dir.",
      "rationale": "New: progressive-polyrepo add-repo fails on the documented YAML shape and default workspaces folder; contained fix (use the yaml package), blocks accurate PAN-5482 docs.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4575",
      "rank": 230,
      "size": "S",
      "importance": "high",
      "score": 72,
      "condition": "ok",
      "dependsOn": [],
      "why": "Kimi ACP cancel is sent with id:\"\" and rejected, so interrupts never stop Kimi; late chunks land after turn_completed. Unblocked.",
      "rationale": "Source-verified cause: effect-acp serializes every notification with an empty id, so session/cancel never reaches Kimi, the provider keeps generating and spending, and 318 late chunks render after turn_completed. Its prerequisite PAN-4563 (replay fixture and pinned host-replay test) merged in #4576, so the dependency is cleared; the rank stays at 224 because it already sat in the high tier with peers of equal score and nothing else about the issue changed.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5552",
      "rank": 230,
      "size": "S",
      "importance": "medium",
      "score": 50,
      "condition": "ok",
      "dependsOn": [],
      "why": "pan docs disable/enable: default session scope does nothing and project scope acts global; DOCS-RAG.md names wrong keys.",
      "rationale": "New: scope plumbing bug where the default flag silently no-ops and project scope disables docs everywhere; small, self-contained.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5454",
      "rank": 231,
      "size": "S",
      "importance": "medium",
      "score": 48,
      "condition": "ok",
      "dependsOn": [],
      "why": "Clients read welcome.tier and gate on capabilities; Account card and pan account status show the paid plan. PAN-4294 merged.",
      "rationale": "Billing PAN-4294 merged and closed 2026-11-16, so this is now unblocked; rank held because it was already placed ahead of the Anywhere tail.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5553",
      "rank": 231,
      "size": "M",
      "importance": "medium",
      "score": 46,
      "condition": "ok",
      "dependsOn": [],
      "why": "pan artifacts share is a stub, printed /s/ wrapper URL has no route, and the briefing names an invalid command.",
      "rationale": "New: three artifact-command gaps (stub share, dead wrapper URL, wrong briefing line); the briefing fix is trivial, the rest needs an implement-or-hide decision.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5116",
      "rank": 232,
      "size": "S",
      "importance": "high",
      "score": 68,
      "condition": "ok",
      "dependsOn": [],
      "why": "restart-all closes the pane but the launcher ignores SIGHUP, so the old ACP host and agent child keep running; stop runtime first.",
      "rationale": "New bug found during PAN-5078 verification: a process leak on every ACP conversation restart-all. Clear root cause and fix; ranked beside other ACP and leaked-process bugs (PAN-4575, PAN-3510).",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5549",
      "rank": 232,
      "size": "XS",
      "importance": "medium",
      "score": 48,
      "condition": "ok",
      "dependsOn": [],
      "why": "pan restore never restores the agents folder that pan sync backs up; backups list it but restore skips it.",
      "rationale": "New: one-line mapping gap in restore.ts; cheap fix that makes the sync backup round-trip complete.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6021",
      "rank": 232,
      "size": "S",
      "importance": "medium",
      "score": 48,
      "condition": "ok",
      "dependsOn": [],
      "why": "Re-review follow-ups to PAN-6014 inline permission cards: wrapped commands, no-description prompts, trailing ellipsis, dismiss key.",
      "rationale": "Dependency PAN-6014 merged (#6018), so the Needs-you conversation-view routing it builds on has landed; rank held.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3510",
      "rank": 233,
      "size": "S",
      "importance": "high",
      "score": 72,
      "condition": "ok",
      "dependsOn": [],
      "why": "Agent stop leaves detached docker-run test containers alive for hours, contending with other agents' quality gates.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4616",
      "rank": 235,
      "size": "S",
      "importance": "medium",
      "score": 58,
      "condition": "ok",
      "dependsOn": [],
      "why": "After PAN-4614 lands, check whether GitHub mergeable honors merge=union; if not, plan a merge-gate fallback",
      "rationale": "New issue: an observation follow-up to in-pipeline PAN-4614; ranked mid-tier because it only matters if GitHub ignores union, and any fallback touches the merge gate's trust boundary and needs its own plan.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4747",
      "rank": 236,
      "size": "S",
      "importance": "high",
      "score": 62,
      "condition": "ok",
      "dependsOn": [],
      "why": "Two pan reloads built into the same generation slot 12s apart; restart lock taken over early, first build died on TS6053.",
      "rationale": "New issue: the restart lock let a second reload into a generation slot mid-build; no bad build went live, so it sits just below the Fly token bug and near the reload cluster (PAN-3508 at 206).",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3355",
      "rank": 237,
      "size": "XS",
      "importance": "high",
      "score": 72,
      "condition": "ok",
      "dependsOn": [],
      "why": "sessionExists collapses 'no such session' and 'could not ask' into false, so callers read not-running when liveness is unknown.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4348",
      "rank": 239,
      "size": "S",
      "importance": "medium",
      "score": 60,
      "condition": "ok",
      "dependsOn": [],
      "why": "Verification emits warn-first evidence of changed files outside every item's files_scope, so scope creep is visible",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3218",
      "rank": 240,
      "size": "S",
      "importance": "high",
      "score": 72,
      "condition": "ok",
      "dependsOn": [],
      "why": "No release-drift signal: an install-breaking fix sat merged and unpublished for ~9 hours with nothing surfacing it.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6429",
      "rank": 240,
      "size": "S",
      "importance": "high",
      "score": 70,
      "condition": "ok",
      "dependsOn": [],
      "why": "release.yml publishes packages serially; npm review holds stack past the 45-min wait, so v0.96.1 needed a manual rerun.",
      "rationale": "New issue since the prior run: every stable release can fail at npm publish and need a manual gh run rerun; the fix (publish all, then wait) is small and contained, so it sits beside the related release-drift item PAN-3218.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3210",
      "rank": 241,
      "size": "XS",
      "importance": "high",
      "score": 72,
      "condition": "ok",
      "dependsOn": [],
      "why": "Close-out teardown scopes by compose project while the guard scopes by working_dir, so an unprefixed dead init container blocks it.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5848",
      "rank": 241,
      "size": "XL",
      "importance": "medium",
      "score": 58,
      "condition": "ok",
      "dependsOn": [],
      "why": "Epic: Resources page overhaul. Layout approved (PAN-5857); linked machines: local page plus strip, no switcher. Container only.",
      "rationale": "Epic container ranked by its children; rank unchanged. New child PAN-5897 (Capacity section) was split out of PAN-5840; the bug children PAN-5842/5843/5844 have merged.",
      "gate": "auto",
      "planning": "auto",
      "isEpic": true
    },
    {
      "issue": "PAN-3108",
      "rank": 244,
      "size": "XS",
      "importance": "high",
      "score": 72,
      "condition": "ok",
      "dependsOn": [],
      "why": "dashboard.log reached 867MB with no rotation — disk cost and un-greppable incident logs exactly when they're needed.",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-3094",
      "rank": 245,
      "size": "XS",
      "importance": "high",
      "score": 72,
      "condition": "ok",
      "dependsOn": [],
      "why": "pan done's merge fallback still force-pushes a fast-forwardable branch, so a rejected push leaves completion half-done.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3012",
      "rank": 246,
      "size": "M",
      "importance": "high",
      "score": 72,
      "condition": "ok",
      "dependsOn": [],
      "why": "Archiving preserves the pointer, not the data: harnesses delete session JSONL on their own schedule and the conversation is unrecoverable.",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-3627",
      "rank": 247,
      "size": "XS",
      "importance": "high",
      "score": 70,
      "condition": "ok",
      "dependsOn": [],
      "why": "backlog-auto-trigger throws on a legitimately empty manifest, so a plain npx @overdeck/core in a non-project dir prints a stack trace.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4346",
      "rank": 249,
      "size": "S",
      "importance": "medium",
      "score": 58,
      "condition": "ok",
      "dependsOn": [],
      "why": "Byte ratchet on the always-loaded rules bundle (40 KB, no ceiling); seeded at current size, growth forbidden",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3235",
      "rank": 251,
      "size": "S",
      "importance": "high",
      "score": 70,
      "condition": "ok",
      "dependsOn": [],
      "why": "Render and answer agent pane-choice menus on the decision card; PAN-3228 shipped the core and CLI, the dashboard UX remains.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4203",
      "rank": 252,
      "size": "L",
      "importance": "high",
      "score": 62,
      "condition": "ok",
      "dependsOn": [],
      "why": "Operator-requested pan replan + right-click Replan: API-archive stale branch, verify, reset, comment, auto-replan from main.",
      "rationale": "Its only blocker PAN-4198 merged (PR #4220) and closed on 2026-09-27, so the Replan menu entry is now unblocked and takes the parent's freed rank 246.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3789",
      "rank": 253,
      "size": "L",
      "importance": "medium",
      "score": 58,
      "condition": "needs-refinement",
      "dependsOn": [],
      "why": "MCP servers configured in standalone Codex never reach Overdeck conversations; no setup, auth or lifecycle story across harnesses",
      "rationale": "New this pass. initCodexHome() rewrites the managed config.toml on every launch and only emits servers passed through opts.mcpServers, so an isolated CODEX_HOME conversation sees none of the operator’s configured servers — this blocked a live MYN task whose repo instructions require Linear MCP. Real gap, but the ask spans provisioning, authentication, lifecycle visibility and cross-harness parity with no PRD, so it is marked needs-refinement and ranked in the enhancement tier rather than the substrate tier.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3175",
      "rank": 254,
      "size": "M",
      "importance": "high",
      "score": 70,
      "condition": "ok",
      "dependsOn": [],
      "why": "Merge-train ordering derives conflicts from file overlap alone, so semantically dependent members batch in any order and break the schema.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6075",
      "rank": 255,
      "size": "M",
      "importance": "medium",
      "score": 58,
      "condition": "ok",
      "dependsOn": [],
      "why": "Single-repo GitLab MRs auto-merge only with a server-recorded approval at the reviewed head; split from PAN-6070.",
      "rationale": "New issue split from in-pipeline PAN-6070 (decision D1). It extends the PAN-5786 reviewed-heads record to single-repo GitLab so an approval cannot carry over to unreviewed pushes; ranked beside other merge-train work.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3332",
      "rank": 258,
      "size": "S",
      "importance": "high",
      "score": 68,
      "condition": "ok",
      "dependsOn": [],
      "why": "A detached slash-command spawn died in 150ms while the UI kept saying 'running in the background'; the activity must own its outcome.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4426",
      "rank": 259,
      "size": "M",
      "importance": "medium",
      "score": 58,
      "condition": "ok",
      "dependsOn": [],
      "why": "Dashboard controls for Deft Directive detection and managed mode over the PAN-3943 library; blocker has closed",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4345",
      "rank": 260,
      "size": "XS",
      "importance": "medium",
      "score": 54,
      "condition": "ok",
      "dependsOn": [],
      "why": "Terse gate-integrity rule (fix the work, never the gate) plus a Rule Authority note in rule authoring",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3013",
      "rank": 261,
      "size": "XS",
      "importance": "high",
      "score": 68,
      "condition": "ok",
      "dependsOn": [],
      "why": "Role-spawn wrote 26 session-scoped hook paths into the durable ~/.claude/settings.json; they fail on every Linear tool call forever.",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-3771",
      "rank": 262,
      "size": "M",
      "importance": "high",
      "score": 66,
      "condition": "ok",
      "dependsOn": [],
      "why": "Conversation search silently empty end-to-end: palette flag off by default, FTS scan manual-only, no summaries.",
      "rationale": "PAN-4243 (the dashboard wedge that forced search off) closed as completed; rank unchanged, the search pipeline gaps in this issue still stand.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4530",
      "rank": 263,
      "size": "XS",
      "importance": "medium",
      "score": 58,
      "condition": "ok",
      "dependsOn": [],
      "why": "Flywheel skill: define 'pipeline clear', go idle with conversation open, and never stop on a stuck pipeline",
      "rationale": "Operator decision 2026-10-04 with replacement text drafted in the body. Skill-text only, but it stops the loop from going quiet on a stuck pipeline, which otherwise reads the same as a clear one.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3533",
      "rank": 264,
      "size": "L",
      "importance": "high",
      "score": 66,
      "condition": "ok",
      "dependsOn": [],
      "why": "No per-project resource partitioning, so one project's docker stacks and installs starve another project's pipeline and the dashboard.",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-3107",
      "rank": 265,
      "size": "S",
      "importance": "high",
      "score": 66,
      "condition": "ok",
      "dependsOn": [],
      "why": "OOM spikes are unattributable after the fact; productize the machine-local memory-attribution census stopgap.",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-4512",
      "rank": 266,
      "size": "M",
      "importance": "medium",
      "score": 52,
      "condition": "needs-refinement",
      "dependsOn": [],
      "why": "Tier escalation config is shown but nothing fires it since the Cut; choose a trigger, persist tierOverrides, re-dispatch",
      "rationale": "PAN-4257 (its blocker) closed, so the pure decideEscalation exists again. Trigger choice is still open in the body, so condition is needs-refinement; Settings currently implies escalation runs.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4510",
      "rank": 269,
      "size": "S",
      "importance": "medium",
      "score": 48,
      "condition": "ok",
      "dependsOn": [],
      "why": "Show effort on issue-view agent rows, conversation rows and Agents-page conversation entries; split from closed PAN-4259",
      "rationale": "Its blocker PAN-4259 closed and supplied the shared label helper, so this display-only follow-up is unblocked. Medium-low value: effort is already visible in the composer chip.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2190",
      "rank": 270,
      "size": "L",
      "importance": "high",
      "score": 76,
      "condition": "ok",
      "dependsOn": [],
      "why": "Decompose routes/workspaces/merge-ops.ts (1,925 lines)",
      "rationale": "Decompose merge-ops.ts (1,925 lines) — new god file from the workspaces split; supervised handoff only.",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-2233",
      "rank": 271,
      "size": "L",
      "importance": "high",
      "score": 76,
      "condition": "ok",
      "dependsOn": [],
      "why": "decompose merge-agent.ts (1,414 lines) into focused modules",
      "rationale": "Decompose merge-agent.ts (1,414 lines) into focused modules; supervised handoff only.",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-2186",
      "rank": 272,
      "size": "S",
      "importance": "high",
      "score": 68,
      "condition": "ok",
      "dependsOn": [],
      "why": "Rescoped: after a merge the pending auto-merge row must clear and tracker labels must match the merged PR. Label-retry half is PAN-3557.",
      "rationale": "Rank changed from 400 to 266: the 2026-09-26 rescope comment relocates both halves to the merge-train cooldown queue (auto-merge-scheduler.ts) and postMergeLifecycle in merge-agent.ts, which gives a concrete goal, so condition moves to ok; the substrate-improvement label sets a high-importance floor.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4632",
      "rank": 273,
      "size": "S",
      "importance": "medium",
      "score": 56,
      "condition": "ok",
      "dependsOn": [],
      "why": "Markdown chip 'Open in File Manager' xdg-opens the file in its MIME app and sticks as the left-click default; drop it, repair stored pref.",
      "rationale": "New issue with a concrete fix and checkable acceptance criteria; it repairs a dashboard default that silently breaks every later markdown-chip click, and the replacement 'Open containing folder' item already landed, so it ranks with peer medium-sized UX bugs.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2242",
      "rank": 275,
      "size": "S",
      "importance": "high",
      "score": 75,
      "condition": "ok",
      "dependsOn": [],
      "why": "Unidentified duplicate caller fires complete-planning in pairs every ~2 minutes (perpetual loop while session survives)",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2240",
      "rank": 276,
      "size": "S",
      "importance": "high",
      "score": 75,
      "condition": "ok",
      "dependsOn": [],
      "why": "pan tell contradicts itself on dead ohmypi sessions",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4926",
      "rank": 277,
      "size": "XS",
      "importance": "medium",
      "score": 64,
      "condition": "ok",
      "dependsOn": [],
      "why": "pan down SIGTERMs the smee pidfile PID without verifying it is smee; a reused PID kills an unrelated process. XS guard + test.",
      "rationale": "New since prior run: a small safety fix with an exact recipe (reuse the isSmeeCommand cmdline guard), placed in the free rank 269 slot.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2243",
      "rank": 278,
      "size": "S",
      "importance": "high",
      "score": 75,
      "condition": "ok",
      "dependsOn": [],
      "why": "pan plan finalize: CLI aborts complete-planning at 90s while the server handler legitimately finishes later (false ✖ Failed)",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2202",
      "rank": 279,
      "size": "S",
      "importance": "high",
      "score": 74,
      "condition": "ok",
      "dependsOn": [],
      "why": "complete-planning silently skips spec promotion on a dead session's unanswered AskUserQuestion",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2237",
      "rank": 280,
      "size": "S",
      "importance": "high",
      "score": 74,
      "condition": "ok",
      "dependsOn": [],
      "why": "pan plan done swallows vbrief quality lint details",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4811",
      "rank": 282,
      "size": "M",
      "importance": "medium",
      "score": 48,
      "condition": "ok",
      "dependsOn": [],
      "why": "Lanes on a new Fly VM plus gauntlet.fly.max_vms cap; PAN-4743 landed the Fly target door, so this is now unblocked.",
      "rationale": "Moved up from rank 277 into the vacated PAN-4743 slot: its only dependency PAN-4743 closed as completed on 2026-11-02, so startFlyTarget exists and lane provisioning can start.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5079",
      "rank": 283,
      "size": "S",
      "importance": "high",
      "score": 68,
      "condition": "ok",
      "dependsOn": [],
      "why": "pan task claim/cancel/done write any id, so a typo leaves a stray row in the committed continue file an agent can't remove.",
      "rationale": "Pipeline-integrity bug: the continue file gates pan done, and the role prompt forbids hand edits, so a typo can wedge completion. The fix copies show's existing check into the write verbs.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5446",
      "rank": 284,
      "size": "S",
      "importance": "medium",
      "score": 56,
      "condition": "ok",
      "dependsOn": [],
      "why": "7 CodeRabbit findings on merged PAN-4590 sast gate; 2 Major: dirty scans not bound to tree, incomplete scans reported as scanned",
      "rationale": "New follow-up to the merged PAN-4590 Semgrep gate. Two findings are correctness issues in an advisory-by-default gate, so it ranks medium, ahead of the low-importance Semgrep UI children.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6139",
      "rank": 284,
      "size": "XL",
      "importance": "medium",
      "score": 58,
      "condition": "ok",
      "dependsOn": [],
      "why": "Slack and Linear umbrella under PAN-6505. Shared intakes are done; Slack is now split across PAN-6141 and PAN-6601 to PAN-6604.",
      "rationale": "The Slack child was split on 2026-12-15, so the epic gains PAN-6601 to PAN-6604 as children; rank unchanged.",
      "gate": "auto",
      "planning": "auto",
      "isEpic": true
    },
    {
      "issue": "PAN-4778",
      "rank": 285,
      "size": "S",
      "importance": "medium",
      "score": 50,
      "condition": "ok",
      "dependsOn": [],
      "why": "Workspace-image CI never published: wrong Fly app, fly not on PATH, no FLY_API_TOKEN (operator). Fly VMs run a June image.",
      "rationale": "New, found while planning PAN-4682; sits next to it because both fix the Fly image path, and until it ships Fly VMs miss the #4652/#4296 Dockerfile changes. Workflow edits need an SSH push and the secret needs an operator.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6569",
      "rank": 285,
      "size": "M",
      "importance": "medium",
      "score": 56,
      "condition": "ok",
      "dependsOn": [],
      "why": "Delegated Linear starts read the issue with the personal Linear key, so a second Linear workspace on one machine cannot start work.",
      "rationale": "New bug from the PAN-6150 live check; it limits each machine to one Linear workspace, so it sits in the Linear agent cluster after PAN-6150.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6570",
      "rank": 286,
      "size": "XS",
      "importance": "medium",
      "score": 50,
      "condition": "ok",
      "dependsOn": [],
      "why": "Linear start-failure text says \"delegate again\", which opens no new session; point users at an @Overdeck mention instead.",
      "rationale": "New small text and docs fix found in the PAN-6150 live check; ranked with the Linear agent cluster.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2211",
      "rank": 287,
      "size": "M",
      "importance": "high",
      "score": 74,
      "condition": "ok",
      "dependsOn": [],
      "why": "writeSwarmSlotCompletion has no production caller; pan done in a slot workspace must record it. Swarm is dormant (Cut D11).",
      "rationale": "Rank held at 280; triage sharpened the fix to one missing caller; siblings PAN-2212/2213 closed.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-570",
      "rank": 287,
      "size": "XS",
      "importance": "medium",
      "score": 50,
      "condition": "needs-refinement",
      "dependsOn": [
        "PAN-2642"
      ],
      "why": "PLAN badge on plan-covered costs; PAN-6056 (#6107) shipped a PLAN badge in the Usage page, so verify and likely close.",
      "rationale": "Rank unchanged; S3 (PAN-6056) merged with a PLAN badge in its breakdown tabs, so this issue may already be delivered and needs a check before anyone picks it up.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2210",
      "rank": 288,
      "size": "M",
      "importance": "high",
      "score": 74,
      "condition": "ok",
      "dependsOn": [],
      "why": "Rewritten pan done has no slot handling: a slot agent takes the issue-level PR/review path. Must record slot completion only.",
      "rationale": "Rank held at 281; triage confirms the risk is sharper post-Cut because pan done has no slot branch at all.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6574",
      "rank": 288,
      "size": "XS",
      "importance": "medium",
      "score": 44,
      "condition": "ok",
      "dependsOn": [],
      "why": "Linear integration member list returns app users (Linear bot, Overdeck app); filter app and deactivated users from the picker.",
      "rationale": "New small query filter found in the PAN-6150 live check, follow-up to the PAN-6528 member listing.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6619",
      "rank": 289,
      "size": "S",
      "importance": "medium",
      "score": 58,
      "condition": "ok",
      "dependsOn": [],
      "why": "Open Linear app installs beyond its owner workspace; verify a second workspace on a suitable machine and independent revocation.",
      "rationale": "New at rank 289 because the 15 private-workspace checks passed and public installation opens the completed Linear integration to users, with owner rollout confirmation and second-workspace verification still required.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6150",
      "rank": 290,
      "size": "S",
      "importance": "medium",
      "score": 50,
      "condition": "ok",
      "dependsOn": [],
      "why": "Linear agent: register the Linear app, set Worker secrets, live end-to-end check. Last of campaign lane B Linear chain.",
      "rationale": "Dependency PAN-6148 closed (merged in #6538), so it is removed from dependsOn; the rank is unchanged because PAN-6149 and PAN-6528 still gate it.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6507",
      "rank": 291,
      "size": "M",
      "importance": "medium",
      "score": 52,
      "condition": "ok",
      "dependsOn": [],
      "why": "GitHub Issues delegation; PAN-6146 intake is done. PRD committed; held while the order book drains for the npm checkpoint.",
      "rationale": "Body now links a committed campaign PRD, so condition moves to ok; rank unchanged because order-book prereqs match the prior DAG. PAN-6146 closed as completed on 2026-12-14, so the why no longer calls it pending; rank unchanged.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2754",
      "rank": 292,
      "size": "S",
      "importance": "high",
      "score": 73,
      "condition": "ok",
      "dependsOn": [],
      "why": "`always` is inert",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6141",
      "rank": 292,
      "size": "M",
      "importance": "medium",
      "score": 54,
      "condition": "ok",
      "dependsOn": [],
      "why": "Slack bot: @mention or DM Overdeck to start work; approvals by DM. Its PAN-6146 shared intake is done.",
      "rationale": "Body now names PAN-6146 as its intake dependency, so dependsOn gains it (github-ref); rank 292 already follows PAN-6146. PAN-6146 closed as completed on 2026-12-14, so the why no longer calls it pending; rank unchanged.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2809",
      "rank": 293,
      "size": "M",
      "importance": "high",
      "score": 73,
      "condition": "ok",
      "dependsOn": [],
      "why": "Live-terminal Playwright UAT blocked in containerized workspaces (node-pty musl/glibc mismatch + Vite/Traefik WS Origin 403)",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6508",
      "rank": 293,
      "size": "M",
      "importance": "medium",
      "score": 46,
      "condition": "ok",
      "dependsOn": [],
      "why": "Jira delegation with status/comment replies. PRD committed; held while order book drains for npm checkpoint.",
      "rationale": "Body now links a committed campaign PRD, so condition moves to ok; rank unchanged because order-book prereqs match the prior DAG.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6601",
      "rank": 294,
      "size": "L",
      "importance": "medium",
      "score": 52,
      "condition": "ok",
      "dependsOn": [
        "PAN-6141"
      ],
      "why": "Slack machine handler: a mention starts an issue or conversation; the PR and answer return to the thread.",
      "rationale": "New issue split from PAN-6141; it makes Slack requests run work and gates the other Slack parts, so it ranks first after PAN-6141.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6603",
      "rank": 295,
      "size": "M",
      "importance": "medium",
      "score": 48,
      "condition": "ok",
      "dependsOn": [
        "PAN-6141",
        "PAN-6601"
      ],
      "why": "Slack install, allowlist, channel defaults in Settings and pan integrations, plus docs. No Slack install is possible without it.",
      "rationale": "New issue split from PAN-6141; it follows PAN-6601, which owns the channel-default config, and nobody can install Slack until it ships.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6602",
      "rank": 296,
      "size": "M",
      "importance": "medium",
      "score": 48,
      "condition": "ok",
      "dependsOn": [
        "PAN-6601"
      ],
      "why": "Slack questions and permission prompts by DM with buttons. New answer path that approves tool use, so needs deep inspection.",
      "rationale": "New issue split from PAN-6141; it depends on the PAN-6601 handler and adds a security-sensitive permission answer path.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6604",
      "rank": 297,
      "size": "S",
      "importance": "medium",
      "score": 44,
      "condition": "ok",
      "dependsOn": [
        "PAN-6141",
        "PAN-6601",
        "PAN-6602",
        "PAN-6603"
      ],
      "why": "Register the Slack app, set Worker secrets, run the live check. Needs operator sign-in and Worker deploy.",
      "rationale": "New issue split from PAN-6141; it is the live check at the end of the Slack chain, so it ranks after all four prerequisites.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1766",
      "rank": 299,
      "size": "S",
      "importance": "high",
      "score": 72,
      "condition": "ok",
      "dependsOn": [],
      "why": "work agents hang on Claude Code settings-file protection when editing .claude/**",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4853",
      "rank": 300,
      "size": "M",
      "importance": "low",
      "score": 40,
      "condition": "ok",
      "dependsOn": [],
      "why": "SageOx dashboard views (session tab, context trace, project panel); blocked by PAN-4852; session-to-issue mapping is a checkpoint",
      "rationale": "Its blocker PAN-4852 has closed, so the dependency is cleared; rank holds because nothing else about the issue changed.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6553",
      "rank": 300,
      "size": "M",
      "importance": "medium",
      "score": 45,
      "condition": "ok",
      "dependsOn": [],
      "why": "8 unsettled CodeRabbit findings on merged budgets PR #6552 (resume/handoff ordering, budget validation). Fix or close each.",
      "rationale": "New follow-up from PAN-6517: several Major findings touch destructive resume and handoff ordering under budget holds, so it sits right after its parent.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6573",
      "rank": 300,
      "size": "S",
      "importance": "medium",
      "score": 50,
      "condition": "ok",
      "dependsOn": [],
      "why": "Running dashboard ignores a CLI pan account login until restart, so the machine stays out of the overdeck.ai directory.",
      "rationale": "New bug from the PAN-6150 live check; contained account-state reload with a clear expected behavior.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2266",
      "rank": 301,
      "size": "M",
      "importance": "high",
      "score": 71,
      "condition": "ok",
      "dependsOn": [],
      "why": "feat: add zcode harness and make it the default for glm-5.2",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1578",
      "rank": 302,
      "size": "M",
      "importance": "high",
      "score": 71,
      "condition": "ok",
      "dependsOn": [],
      "why": "GitHub Copilot CLI as a first-class harness (pipeline peer to Claude Code, Pi, Codex)",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-6576",
      "rank": 302,
      "size": "M",
      "importance": "medium",
      "score": 40,
      "condition": "ok",
      "dependsOn": [],
      "why": "Delivery-metrics follow-ups from PR #6560: capture coverage, verdict durability offline, partial 7-day totals, docs. Unblocked.",
      "rationale": "Its only dependency PAN-6519 is now closed, so dependsOn is cleared; rank kept beside the slot PAN-6519 vacated since the follow-ups are medium-impact P3 work.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-466",
      "rank": 305,
      "size": "M",
      "importance": "high",
      "score": 71,
      "condition": "ok",
      "dependsOn": [],
      "why": "Add QwenCoder CLI as a supported runtime alongside Claude Code and Codex",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6138",
      "rank": 310,
      "size": "L",
      "importance": "low",
      "score": 36,
      "condition": "ok",
      "dependsOn": [],
      "why": "Browser P8c: bind certificate trust to the cert Chromium received; needs a design, CDP hides the cert before commit.",
      "rationale": "Rank unchanged; dropped PAN-6044 from dependsOn because it merged and closed.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1311",
      "rank": 311,
      "size": "M",
      "importance": "high",
      "score": 70,
      "condition": "needs-refinement",
      "dependsOn": [],
      "why": "Swarm: fast-track tier",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-4863",
      "rank": 313,
      "size": "S",
      "importance": "medium",
      "score": 45,
      "condition": "ok",
      "dependsOn": [],
      "why": "Manual AC-10 check of Anywhere connect on a real systemd VPS; needs a release shipping `pan connect` and a human-provisioned VPS.",
      "rationale": "New issue split out of in-pipeline PAN-4774: Fly VMs lack systemd as PID 1, so AC-10 (connect survives logout and reboot) must run on a real VPS against the first release that ships `pan connect`. It is an operator-run verification step, so it takes free rank 307 beside the Anywhere epic and moves no other node.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1246",
      "rank": 314,
      "size": "M",
      "importance": "high",
      "score": 70,
      "condition": "ok",
      "dependsOn": [],
      "why": "Perf: projection-cached VCS driver for diff/checkpoint reads (port of t3code #2586)",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1253",
      "rank": 315,
      "size": "M",
      "importance": "high",
      "score": 70,
      "condition": "needs-refinement",
      "dependsOn": [],
      "why": "Flywheel: respect issue dependencies before autopicking work",
      "rationale": "Triage: the flywheel is now a loop skill driven by order books / backlog sequence; the dependency-awareness ask may still apply to its pick logic. Rank held.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1357",
      "rank": 316,
      "size": "M",
      "importance": "high",
      "score": 70,
      "condition": "ok",
      "dependsOn": [],
      "why": "Template conversations: load curated skill bundles into a single conversation",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6121",
      "rank": 316,
      "size": "S",
      "importance": "medium",
      "score": 30,
      "condition": "needs-refinement",
      "dependsOn": [],
      "why": "Duplicate of PAN-6119 (same two PAN-6058 security-review findings, filed twice); close one before work starts.",
      "rationale": "PAN-6058 merged, so its dependency is dropped; still a duplicate of PAN-6119 and stays needs-refinement.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1915",
      "rank": 317,
      "size": "M",
      "importance": "high",
      "score": 69,
      "condition": "ok",
      "dependsOn": [],
      "why": "enhancement(security): API key at-rest hardening",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3333",
      "rank": 318,
      "size": "M",
      "importance": "medium",
      "score": 46,
      "condition": "ok",
      "dependsOn": [],
      "why": "Model pickers show $/1M, useless under a subscription; show relative plan drain, reading S3's plan-capacity table.",
      "rationale": "Rank unchanged; dropped PAN-6056 from dependsOn because it merged and closed.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4886",
      "rank": 318,
      "size": "S",
      "importance": "medium",
      "score": 45,
      "condition": "ok",
      "dependsOn": [],
      "why": "Live relay check on Fly unrun three times: device codes expire unapproved. Needs an operator present to approve one code.",
      "rationale": "A third run on 2026-11-04 failed on the same blocker (two device codes expired unapproved), so it stays at its rank; it needs a scheduled operator window, not more agent attempts.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1435",
      "rank": 319,
      "size": "XS",
      "importance": "high",
      "score": 69,
      "condition": "ok",
      "dependsOn": [],
      "why": "API keys in ~/.panopticon/config.yaml stored as plaintext",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6605",
      "rank": 319,
      "size": "L",
      "importance": "medium",
      "score": 46,
      "condition": "ok",
      "dependsOn": [],
      "why": "Rally ids (US100) fail workspace, branch and spec lookups, so no Rally issue can finish the pipeline. Up to 46 files.",
      "rationale": "New bug that blocks every Rally issue however it is started; it ranks just ahead of PAN-6509 and the PAN-6523 cross-provider check, with a niche tracker limiting its reach.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6071",
      "rank": 320,
      "size": "M",
      "importance": "medium",
      "score": 48,
      "condition": "ok",
      "dependsOn": [],
      "why": "Browser P8b: render profile chip menu, cert interstitial and permission prompt in the stream pane; P2, P3 and P8 have landed.",
      "rationale": "Rank unchanged; dropped PAN-6039 from dependsOn because P3 browser chrome merged (#6189) and closed, so no open blocker remains.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6509",
      "rank": 320,
      "size": "M",
      "importance": "low",
      "score": 38,
      "condition": "ok",
      "dependsOn": [],
      "why": "Rally delegation; niche tracker. PRD committed; held while order book drains for npm checkpoint.",
      "rationale": "Body now links a committed campaign PRD, so condition moves to ok; rank unchanged because order-book prereqs match the prior DAG.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4297",
      "rank": 322,
      "size": "L",
      "importance": "medium",
      "score": 62,
      "condition": "ok",
      "dependsOn": [],
      "why": "Hosted encrypted vault on overdeck.ai in tester mode; account service built 2026-10-02, billing no longer a prerequisite",
      "rationale": "Billing PAN-4294 merged and closed 2026-11-16; this never depended on it (tester mode), and the storage add-on PAN-5456 waits on this issue, so rank held.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2350",
      "rank": 323,
      "size": "L",
      "importance": "high",
      "score": 69,
      "condition": "needs-refinement",
      "dependsOn": [],
      "why": "Epic rebaselined 2026-09-28; account service and share-service slice 1 built 2026-10-02. Children carry the order.",
      "rationale": "Rank and operator gate held. Children PAN-4645, PAN-4654 and PAN-4650 (conversations across machines) closed as completed on 2026-11-01; remaining children keep their order.",
      "gate": "blocked",
      "planning": "skip",
      "isEpic": true
    },
    {
      "issue": "PAN-1217",
      "rank": 324,
      "size": "XS",
      "importance": "high",
      "score": 69,
      "condition": "ok",
      "dependsOn": [],
      "why": "Requirements reviewer: classify each AC as in_pr_scope vs whole_feature_scope, only !-block in-PR-scope items",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2079",
      "rank": 325,
      "size": "M",
      "importance": "high",
      "score": 60,
      "condition": "needs-refinement",
      "dependsOn": [],
      "why": "Inbox spine: boot reconciliation (producer #1) is gone; may still be worth pursuing for pending AUQ, cost alerts and other producers",
      "rationale": "Labelled substrate-improvement, so the label floor makes it at least high. Blocker PAN-2077 closed and parent epic PAN-2075 closed. Triage: boot reconciliation, the epic's first producer, is deleted, but the general Inbox-spine idea may still be worth pursuing for other producers (pending AUQ, cost alerts). Lifted from the stale tail; needs a re-scope before pickup. Blocker PAN-2077 closed since the prior run; dependsOn pruned.",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-4204",
      "rank": 326,
      "size": "S",
      "importance": "medium",
      "score": 55,
      "condition": "ok",
      "dependsOn": [
        "PAN-4203"
      ],
      "why": "Sync-main conflict error dumps every file path; show the count, a Replan button, and Open workspace only for few conflicts.",
      "rationale": "New issue split from PAN-4198 (part 4). It depends explicitly on PAN-4203 because its main button calls the Replan endpoint, so it sits in the first free slot after PAN-4203. Scope is small and fully located (server message, route payload, two frontend callers, CLI hint), so condition is ok.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1219",
      "rank": 327,
      "size": "M",
      "importance": "high",
      "score": 69,
      "condition": "needs-refinement",
      "dependsOn": [],
      "why": "Promote across-cycle review state to first-class data (cycle SHA, prior findings) instead of prompt-derived",
      "rationale": "Triage: the record anchor is gone but convergence still reads round artifacts; the SHA-derivation fragility may still apply. Rank held.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1451",
      "rank": 328,
      "size": "M",
      "importance": "high",
      "score": 68,
      "condition": "needs-refinement",
      "dependsOn": [],
      "why": "PAN-1124 follow-up: complete planning-on-main pivot (dropped ACs from scope drift)",
      "rationale": "Triage: planning artifacts now live in .pan/ on the feature branch; verify remaining ACs against that final model. Rank held.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1452",
      "rank": 329,
      "size": "M",
      "importance": "high",
      "score": 68,
      "condition": "ok",
      "dependsOn": [],
      "why": "PAN-1381 follow-up: per-reviewer restart with model override (architectural mismatch with PAN-1048)",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1553",
      "rank": 330,
      "size": "M",
      "importance": "high",
      "score": 68,
      "condition": "ok",
      "dependsOn": [],
      "why": "Investigate Claude Code Fast mode support (and fast-tier pricing)",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-1479",
      "rank": 334,
      "size": "M",
      "importance": "high",
      "score": 68,
      "condition": "ok",
      "dependsOn": [],
      "why": "RTK: Add telemetry to measure token savings from bash output compression",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2720",
      "rank": 336,
      "size": "M",
      "importance": "high",
      "score": 67,
      "condition": "ok",
      "dependsOn": [],
      "why": "File-size ratchet counts lines, so it rewards line-packing on the god files it means to improve",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6280",
      "rank": 336,
      "size": "XS",
      "importance": "low",
      "score": 30,
      "condition": "ok",
      "dependsOn": [],
      "why": "Verify a physical USB FIDO key completes passkey flows in server Chromium; needs real hardware, so operator-run. P10 merged.",
      "rationale": "Rank unchanged; dropped PAN-6046 (Browser P10) from dependsOn because it merged and closed, so this check can run now.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6310",
      "rank": 336,
      "size": "M",
      "importance": "medium",
      "score": 40,
      "condition": "ok",
      "dependsOn": [],
      "why": "Native desktop tabs: Electron cancels confirm/alert/prompt; bridge them to the person or agent. P14 (PAN-6050) merged.",
      "rationale": "Rank kept; dropped PAN-6050 from dependsOn because P14 merged (PR #6311), so this follow-up is now unblocked.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2358",
      "rank": 338,
      "size": "M",
      "importance": "high",
      "score": 67,
      "condition": "ok",
      "dependsOn": [],
      "why": "PAN-2145 follow-up: restore PAN-1535 hardening in transformMessageForHarness (rewritten during conversations.ts decomposition)",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2193",
      "rank": 340,
      "size": "S",
      "importance": "high",
      "score": 66,
      "condition": "ok",
      "dependsOn": [],
      "why": "Held issues (objection/parked/vetoed/needs-handoff) are invisible in the Command Deck tree",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1984",
      "rank": 341,
      "size": "XS",
      "importance": "high",
      "score": 66,
      "condition": "ok",
      "dependsOn": [],
      "why": "Migrate or delete the 18 dead panopticon.db modules referenced by ~30 test files (#1983 follow-up)",
      "rationale": "Re-derived cross-reference this pass: the body opens 'Follow-up to #1983' and says #1983's code already landed, so it is narrative history, not a blocker - recorded as an informs edge, not dependsOn. Rank unchanged.",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-1913",
      "rank": 342,
      "size": "XS",
      "importance": "high",
      "score": 66,
      "condition": "ok",
      "dependsOn": [],
      "why": "Project description: show on click, edit in dashboard, mirror into the project layer (and document what's in .pan and ~/.panopticon)",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6227",
      "rank": 342,
      "size": "M",
      "importance": "medium",
      "score": 48,
      "condition": "needs-refinement",
      "dependsOn": [],
      "why": "Tracking log for bot-connection snags; its own fixes moved to PAN-6236 and PAN-6230, so nothing is left to implement here.",
      "rationale": "Rank unchanged: the new comment adds a merge-train visibility snag (pan show omits cooldown and mergeAt), but this remains a tracking log with no work of its own.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-955",
      "rank": 345,
      "size": "S",
      "importance": "high",
      "score": 66,
      "condition": "ok",
      "dependsOn": [],
      "why": "Workspace devcontainer template versioning + re-render on demand",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-807",
      "rank": 346,
      "size": "L",
      "importance": "high",
      "score": 66,
      "condition": "ok",
      "dependsOn": [],
      "why": "Epic C: Workspace state sanity on spawn",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-471",
      "rank": 348,
      "size": "M",
      "importance": "high",
      "score": 65,
      "condition": "ok",
      "dependsOn": [],
      "why": "Cost reconciler: auto-trigger on agent lifecycle events with debounce",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6523",
      "rank": 352,
      "size": "L",
      "importance": "medium",
      "score": 40,
      "condition": "ok",
      "dependsOn": [
        "PAN-6507",
        "PAN-6508",
        "PAN-6509",
        "PAN-6150",
        "PAN-6141",
        "PAN-6604",
        "PAN-6605"
      ],
      "why": "Cross-provider pilot scorecard; final campaign check after the GitHub, Jira, Rally, Linear and Slack intakes.",
      "rationale": "Gains PAN-6604 (live Slack check) and PAN-6605 (Rally ids through the pipeline) as prerequisites, because its cross-provider run needs both; rank unchanged and still after every prerequisite.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2717",
      "rank": 358,
      "size": "S",
      "importance": "medium",
      "score": 62,
      "condition": "ok",
      "dependsOn": [],
      "why": "conversation permission waits missing from Awareness; strengthen alert pulse",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4306",
      "rank": 362,
      "size": "M",
      "importance": "medium",
      "score": 61,
      "condition": "ok",
      "dependsOn": [],
      "why": "Move phase/role/cleanup telemetry from activity.entry to activity.detailed so it stops evicting news; blocked by PAN-4300",
      "rationale": "New issue split out of in-pipeline PAN-4301 with verified emit sites and ACs; ranked in the medium band because it waits on PAN-4300 (in pipeline) and is feed hygiene, not substrate.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3701",
      "rank": 363,
      "size": "L",
      "importance": "high",
      "score": 62,
      "condition": "ok",
      "dependsOn": [],
      "why": "Four separate first-party LLM client stacks; consolidate onto effect/unstable/ai LanguageModel + ExecutionPlan. PRD written.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4552",
      "rank": 365,
      "size": "M",
      "importance": "medium",
      "score": 61,
      "condition": "ok",
      "dependsOn": [],
      "why": "Fresh-host setup errors still say 'edit config'/'run X'; audit each to auto-fix or one click, and find other first-launch dialogs",
      "rationale": "New since the prior run: a follow-up to the three fresh-WSL2-host fixes in v0.66.0, ranked in the first-run reliability band beside PAN-2572 because unfixed setup hints and hidden first-launch dialogs block new hosts before any pipeline work can start.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2649",
      "rank": 369,
      "size": "S",
      "importance": "medium",
      "score": 61,
      "condition": "ok",
      "dependsOn": [],
      "why": "Ctrl+K conversation search indexes Claude transcripts only",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2572",
      "rank": 371,
      "size": "M",
      "importance": "medium",
      "score": 61,
      "condition": "ok",
      "dependsOn": [],
      "why": "Noisy EBADENGINE + deprecation warnings on npx/npm install make a healthy install look broken",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2563",
      "rank": 372,
      "size": "S",
      "importance": "medium",
      "score": 60,
      "condition": "ok",
      "dependsOn": [],
      "why": "npm-flavor desktop (npx @overdeck/desktop) lacks node_modules for the server's externalized deps",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5866",
      "rank": 372,
      "size": "M",
      "importance": "medium",
      "score": 52,
      "condition": "ok",
      "dependsOn": [],
      "why": "Record the sender of each delivered message so conversation search ranks operator words above agent reports.",
      "rationale": "Its blocker PAN-5850 (prompt tagging in conversation search) closed as completed, so the dependency is dropped and the issue is now workable at its existing rank.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5867",
      "rank": 372,
      "size": "S",
      "importance": "medium",
      "score": 54,
      "condition": "ok",
      "dependsOn": [],
      "why": "Palette: return conversationsTotal and show a 'Show N more conversations' row when more than 15 match.",
      "rationale": "New split from PAN-5850: a small, self-contained palette change with clear acceptance criteria that surfaces buried matches; ranked beside its parent.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6597",
      "rank": 372,
      "size": "S",
      "importance": "medium",
      "score": 58,
      "condition": "ok",
      "dependsOn": [],
      "why": "Every /okf command and pan knowledge fail when the first python3 lacks PyYAML; pan install must supply it and pan doctor report it.",
      "rationale": "Rank is unchanged: PAN-6596 merged okf v0.2.0, so every okf command now starts with okf.py and fails at its first step when the first python3 lacks PyYAML; it stays with the other mid-tier setup bugs, ahead of the OKF integration work (PAN-4409).",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2554",
      "rank": 373,
      "size": "S",
      "importance": "medium",
      "score": 60,
      "condition": "ok",
      "dependsOn": [],
      "why": "clicking a project doesn't update the browser URL",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-4303",
      "rank": 377,
      "size": "S",
      "importance": "medium",
      "score": 58,
      "condition": "needs-refinement",
      "dependsOn": [],
      "why": "Steer busy Codex app-server turns via turn/steer; verify first whether turn/start already steers. Needs PAN-4292's steerKind.",
      "rationale": "New issue split from in-pipeline PAN-4292; it cannot start until PAN-4292 adds HarnessBehavior.steerKind, and its first step is an open verification question, so it sits in the free rank 374 slot among comparable medium conversation-delivery fixes.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2501",
      "rank": 379,
      "size": "S",
      "importance": "medium",
      "score": 59,
      "condition": "ok",
      "dependsOn": [],
      "why": "deleteResourceVenvEffect's HttpRouter.schemaParams call fails typecheck under the root tsconfig (masked by src/dashboard/** exclusion)",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2492",
      "rank": 380,
      "size": "S",
      "importance": "medium",
      "score": 59,
      "condition": "needs-refinement",
      "dependsOn": [],
      "why": "pane-detected waits (rate-limit/session-resume) surface as 'needs you' but cannot be answered from the dashboard",
      "rationale": "Condition changed: PAN-3113, PAN-3234 and PAN-3235 were filed since the last pass and cover the same ground concretely — pane-choice detection, health wiring, and an answerable decision card. This issue is likely subsumed; re-scope it to whatever those three do not cover, or close it as superseded. Rank preserved.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5865",
      "rank": 381,
      "size": "M",
      "importance": "medium",
      "score": 50,
      "condition": "ok",
      "dependsOn": [],
      "why": "Add a calibrated traced-cost assertion beside Linux pid-net so budget 50 still catches slow leaks; confirm Herdr churn first.",
      "rationale": "Rank unchanged: dependency PAN-5836 (flaky main CI budgets) closed and is dropped; it restores CI smoke sensitivity lost when the Linux budget rose to 50.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6030",
      "rank": 381,
      "size": "S",
      "importance": "medium",
      "score": 52,
      "condition": "ok",
      "dependsOn": [],
      "why": "Costs page shows a 'null' issue row with $14,821; fold string-null cost rows into unattributed and fix the writer. Clear ACs.",
      "rationale": "New bug with clear acceptance criteria; a visible cost-attribution error but self-contained, so it ranks with other medium cost-accuracy work beside PAN-5865.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2454",
      "rank": 384,
      "size": "S",
      "importance": "medium",
      "score": 59,
      "condition": "ok",
      "dependsOn": [],
      "why": "ratchet audit fails per-commit on push ranges whose NET baseline delta is zero",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2428",
      "rank": 385,
      "size": "XS",
      "importance": "medium",
      "score": 58,
      "condition": "ok",
      "dependsOn": [],
      "why": "MYN workspace Traefik routing broken post-rebrand",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2416",
      "rank": 387,
      "size": "S",
      "importance": "medium",
      "score": 58,
      "condition": "ok",
      "dependsOn": [],
      "why": "codex agents can wedge on the Codex CLI first-run/consent screen",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4250",
      "rank": 388,
      "size": "XS",
      "importance": "medium",
      "score": 58,
      "condition": "ok",
      "dependsOn": [],
      "why": "Stale dated CONVERSATION_TITLE_MODEL literal throws UnknownModelError when titleModel config is unset; one-line fix plus audit",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2287",
      "rank": 391,
      "size": "S",
      "importance": "medium",
      "score": 58,
      "condition": "ok",
      "dependsOn": [],
      "why": "every supervisor.log line written twice",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-5372",
      "rank": 392,
      "size": "XS",
      "importance": "medium",
      "score": 58,
      "condition": "ok",
      "dependsOn": [],
      "why": "First split in a Stage deck remounts the open pane, silently dropping an unsaved editor draft; fix with a stable key per paneId.",
      "rationale": "New issue: small, well-located data-loss bug in PaneLayoutView, ranked with the other medium XS correctness fixes in the free rank-392 slot.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3661",
      "rank": 393,
      "size": "XS",
      "importance": "medium",
      "score": 58,
      "condition": "ok",
      "dependsOn": [],
      "why": "Secure review-mode dispatch dropped the HTTP-200 semantic-rejection surface; two frontend tests fail locally while CI stays green.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3288",
      "rank": 394,
      "size": "XS",
      "importance": "medium",
      "score": 58,
      "condition": "ok",
      "dependsOn": [],
      "why": "Dev-checkout preflight: after a git pull that adds a dep, the CLI dies with ERR_MODULE_NOT_FOUND instead of saying 'run bun install'.",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-3164",
      "rank": 395,
      "size": "XS",
      "importance": "medium",
      "score": 58,
      "condition": "ok",
      "dependsOn": [],
      "why": "probeUatStack reports readiness from container count, so the UI offers 'Open UAT frontend' while the API is still resolving Maven deps.",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-5436",
      "rank": 398,
      "size": "L",
      "importance": "medium",
      "score": 48,
      "condition": "ok",
      "dependsOn": [],
      "why": "React Compiler burn-down for components/chat: 44 skips in 30 files, then drop 163 manual memo sites. PAN-4561 has merged.",
      "rationale": "PAN-4561 merged on 2026-11-16, so the blocking dependency is gone; rank unchanged because PAN-5435 (shared hooks) should land first.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5438",
      "rank": 399,
      "size": "L",
      "importance": "medium",
      "score": 48,
      "condition": "ok",
      "dependsOn": [],
      "why": "React Compiler burn-down for Command Deck, Stage, frame, dock: 56 skips, 237 memo sites. PAN-4561 has merged.",
      "rationale": "PAN-4561 merged on 2026-11-16, so the blocking dependency is gone; rank unchanged because PAN-5435 (shared hooks) should land first.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5366",
      "rank": 400,
      "size": "M",
      "importance": "medium",
      "score": 52,
      "condition": "ok",
      "dependsOn": [],
      "why": "Conversation page cannot show whether per-turn memory injection reaches it; add a state route and a status-line part.",
      "rationale": "Its dependency PAN-5359 merged, so it is now unblocked; rank is unchanged.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3944",
      "rank": 401,
      "size": "S",
      "importance": "medium",
      "score": 45,
      "condition": "needs-refinement",
      "dependsOn": [],
      "why": "Main fix landed (host-backed targets skip Herdr agent.prompt); remaining: buffer bracketed paste in the app-server host, placeholder guard",
      "rationale": "The root-cause fix is on main with a regression test; what is left are two optional hardening follow-ups. Needs a re-scope to those.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5792",
      "rank": 401,
      "size": "XS",
      "importance": "high",
      "score": 45,
      "condition": "ok",
      "dependsOn": [],
      "why": "Fix on main (bc733bb0b83, 31552d1bdc1); left open until a held-for-UAT GitLab MR is seen staying ready past the gate TTL.",
      "rationale": "Both fix commits landed on main and the issue stays open only for a live soak check, so it drops from rank 15 to the fixed-on-main tier; importance stays high because of the substrate-improvement label.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3829",
      "rank": 402,
      "size": "L",
      "importance": "medium",
      "score": 58,
      "condition": "ok",
      "dependsOn": [],
      "why": "Managed Claude launch home: overlay hooks/settings/plugins/auth without touching native ~/.claude (draft at handoff/20260909/main)",
      "rationale": "New this run: medium/58 — Managed Claude launch home: overlay hooks/settings/plugins/auth without touching native ~/.claude (draft at handoff/20260909/main).",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2280",
      "rank": 403,
      "size": "M",
      "importance": "medium",
      "score": 57,
      "condition": "ok",
      "dependsOn": [],
      "why": "Resumed conversations wedge without writing transcripts when dashboard is black-holed",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2197",
      "rank": 404,
      "size": "S",
      "importance": "medium",
      "score": 57,
      "condition": "ok",
      "dependsOn": [],
      "why": "work agents skip `pan done` (manual push instead)",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2069",
      "rank": 405,
      "size": "XS",
      "importance": "medium",
      "score": 57,
      "condition": "ok",
      "dependsOn": [],
      "why": "caveman: follow-up gaps",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5921",
      "rank": 406,
      "size": "M",
      "importance": "medium",
      "score": 50,
      "condition": "ok",
      "dependsOn": [],
      "why": "Resources Disk: Remove workspace of a closed issue via the action door, refusing dirty, unpushed, nested or polyrepo worktrees.",
      "rationale": "Blocker PAN-5846 merged 2026-12-03; now startable but still a routine Resources feature, so its rank holds.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5976",
      "rank": 406,
      "size": "S",
      "importance": "medium",
      "score": 48,
      "condition": "ok",
      "dependsOn": [],
      "why": "Home composer shrinks to ~120 px beside the project chip and the mode button clips to \"Simpl\" at 390 px phone width.",
      "rationale": "New UI layout bug on phone-width screens with a clear fix and test; useful for mobile use and the tutorial, but cosmetic, so it sits with other medium UI work.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4208",
      "rank": 408,
      "size": "M",
      "importance": "medium",
      "score": 58,
      "condition": "ok",
      "dependsOn": [],
      "why": "#4205 follow-ups: Effect-free config read for telemetry to hit <100ms pan --version; CI import test for lazy command targets",
      "rationale": "New issue (2026-09-25), filed from the #4205 review. #4205 cut pan --version from 560 to 180 ms but missed the PAN-4195 target of under 100 ms; item 1 closes that gap by keeping effect out of the telemetry config read. Item 2 adds CI coverage that lazy loading removed, so a broken import in tell/start/done fails CI instead of at run time. Scope is concrete with three numbered tasks, so condition is ok; placed just below PAN-4195 in a free slot among score-58 medium work.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1846",
      "rank": 409,
      "size": "S",
      "importance": "medium",
      "score": 57,
      "condition": "needs-refinement",
      "dependsOn": [],
      "why": "unbounded log growth",
      "rationale": "Triage: deacon-lite's 5 routines produce far less log volume than the 40-routine loop; verify growth/rotation is still a live concern. Rank held.",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-1830",
      "rank": 410,
      "size": "S",
      "importance": "medium",
      "score": 57,
      "condition": "ok",
      "dependsOn": [],
      "why": "Reviewer stuck on gpt-5.5 rate-limit modal blocks REVIEWER_READY",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1816",
      "rank": 411,
      "size": "S",
      "importance": "medium",
      "score": 56,
      "condition": "ok",
      "dependsOn": [],
      "why": "Scratch/UAT-lifecycle issues (PAN-18031) enter the real pipeline: kanban, review convoys, agent registry",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1795",
      "rank": 412,
      "size": "S",
      "importance": "medium",
      "score": 56,
      "condition": "ok",
      "dependsOn": [],
      "why": "Codebase map bootstrapped in planning worktree is never promoted to main",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1755",
      "rank": 416,
      "size": "S",
      "importance": "medium",
      "score": 56,
      "condition": "ok",
      "dependsOn": [],
      "why": "uat stuck-assembly cap (30m) kills slow-but-alive assemblies and leaves orphaned conflict agents racing the next generation",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3516",
      "rank": 417,
      "size": "XS",
      "importance": "medium",
      "score": 56,
      "condition": "ok",
      "dependsOn": [],
      "why": "Repo .claude/skills holds stale duplicates of pan-handoff, pan-flywheel and okf, so overdeck-dev sessions load outdated skill text.",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-3016",
      "rank": 421,
      "size": "M",
      "importance": "medium",
      "score": 56,
      "condition": "ok",
      "dependsOn": [],
      "why": "Operator ask: every view should be URL-addressable; cockpit tabs, stage panes and several drawers are still local state.",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-5862",
      "rank": 421,
      "size": "M",
      "importance": "medium",
      "score": 45,
      "condition": "ok",
      "dependsOn": [],
      "why": "Stamp started_by on the remaining conversation creation doors and make startOrigin required. PAN-5849 merged; unblocked.",
      "rationale": "Its only dependency, PAN-5849, merged on 2026-12-03, so it is now startable and takes the slot PAN-5849 left.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5919",
      "rank": 421,
      "size": "XS",
      "importance": "medium",
      "score": 48,
      "condition": "ok",
      "dependsOn": [],
      "why": "Backlog page order-book membership reads a promotedIssues Set that only grows; derive it from /api/orders data.",
      "rationale": "Rank unchanged. A small frontend bug CodeRabbit found on PR #5890 (PAN-5882), which merged on 2026-12-03; rows keep showing order-book membership after the book completes. The fix is mechanical and self-contained.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3890",
      "rank": 422,
      "size": "S",
      "importance": "medium",
      "score": 56,
      "condition": "ok",
      "dependsOn": [],
      "why": "opencode provider stream errors (rate limit) are invisible in the feed and never retried; first message dies silently",
      "rationale": "New this run: medium/56 — opencode provider stream errors (rate limit) are invisible in the feed and never retried; first message dies silently.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5028",
      "rank": 424,
      "size": "M",
      "importance": "medium",
      "score": 64,
      "condition": "ok",
      "dependsOn": [],
      "why": "list_pending_input loses a conversation's AskUserQuestion after the PAN-1520 deny hook, contrary to the existing test's contract.",
      "rationale": "Hosted bots and the phone rely on this list; probably the same root cause as PAN-5048, so whichever lands first should check the other.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5386",
      "rank": 425,
      "size": "XS",
      "importance": "medium",
      "score": 46,
      "condition": "ok",
      "dependsOn": [],
      "why": "CodeRabbit follow-up for PAN-5361 (PR #5373): 1 Major finding, baseline burst can hide an idle regression in bare-host smoke",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1673",
      "rank": 426,
      "size": "S",
      "importance": "medium",
      "score": 55,
      "condition": "ok",
      "dependsOn": [],
      "why": "Regression: pi + gpt-5.5 fails with 'No API key for provider: openai-codex' (worked previously)",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5227",
      "rank": 427,
      "size": "S",
      "importance": "medium",
      "score": 58,
      "condition": "ok",
      "dependsOn": [],
      "why": "Closed-issue reaper re-checks every issue's state every 60 s, spending ~25% of the GitHub App REST bucket while idle.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5439",
      "rank": 428,
      "size": "L",
      "importance": "medium",
      "score": 46,
      "condition": "ok",
      "dependsOn": [],
      "why": "React Compiler burn-down for explorer, God View, conversations, workspace, project: 40 skips, 132 memo sites.",
      "rationale": "PAN-4561 merged on 2026-11-16, so the blocking dependency is gone; rank unchanged because PAN-5435 (shared hooks) should land first.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1669",
      "rank": 429,
      "size": "S",
      "importance": "medium",
      "score": 55,
      "condition": "ok",
      "dependsOn": [],
      "why": "restart-with-model doesn't emit a live event",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1627",
      "rank": 431,
      "size": "M",
      "importance": "medium",
      "score": 55,
      "condition": "ok",
      "dependsOn": [],
      "why": "Substrate: Claude Code's native .claude/** settings-edit protection wedges in-scope work agents (un-overridable by PreToolUse auto-appr…",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1624",
      "rank": 432,
      "size": "S",
      "importance": "medium",
      "score": 55,
      "condition": "ok",
      "dependsOn": [],
      "why": "pan handoff --author external: authored doc is socket_write-ten but never submitted",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3901",
      "rank": 433,
      "size": "S",
      "importance": "medium",
      "score": 55,
      "condition": "ok",
      "dependsOn": [],
      "why": "test-skip gate has no audited exemption for opt-in live suites (skipIf on env/binary); allowlist row with justification",
      "rationale": "New this run: medium/55 — test-skip gate has no audited exemption for opt-in live suites (skipIf on env/binary); allowlist row with justification.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5437",
      "rank": 435,
      "size": "M",
      "importance": "medium",
      "score": 44,
      "condition": "ok",
      "dependsOn": [],
      "why": "React Compiler burn-down for components/Settings: 60 skips in 31 files, 27 memo sites. PAN-4561 has merged.",
      "rationale": "PAN-4561 merged on 2026-11-16, so the blocking dependency is gone; rank unchanged because PAN-5435 (shared hooks) should land first.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3862",
      "rank": 436,
      "size": "L",
      "importance": "medium",
      "score": 55,
      "condition": "needs-refinement",
      "dependsOn": [],
      "why": "/agents-v2 machine session explorer over Herdr + all tmux servers; local first, remote via the PAN-3762 environment model",
      "rationale": "Triage: verify whether /agents-v2 was built during the terminal-backend work or remains open. Rank held.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1572",
      "rank": 437,
      "size": "M",
      "importance": "medium",
      "score": 54,
      "condition": "needs-refinement",
      "dependsOn": [],
      "why": "Settings permission-mode can desync from the resolved mode; body cites the removed DSP flag and a renamed symbol — rewrite first",
      "rationale": "Rank, size, score and importance unchanged; only the condition moves. The 2026-09-24 touch is metadata (no new comment, no body edit), but verifying the prior pass's claim showed it was wrong: `resolvePermissionModeSync` does not exist and no code emits `--dangerously-skip-permissions` any more — every remaining hit in src/ is a comment or a docstring. The hazard the issue describes is still live in renamed form: `config.claude.permissionMode` still defaults to 'bypass' (settings-api.ts:793) and `getClaudePermissionFlags` (claude-permissions.ts:79) still emits `--permission-mode bypassPermissions` for it, so Settings can still disagree with the resolved mode and all three asks stand. The body needs a rewrite to the current flag and symbol names before anyone works it, which is what needs-refinement records.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4627",
      "rank": 438,
      "size": "S",
      "importance": "medium",
      "score": 55,
      "condition": "ok",
      "dependsOn": [],
      "why": "Homebrew Claude Code installs get a copy-only upgrade banner; make the brew plan runnable and auto-upgrade outdated runnable installs.",
      "rationale": "New issue: a convenience fix for the PAN-4359 upgrade banner on Homebrew installs plus automatic upgrades; useful but not blocking, so it sits with medium-tier dashboard polish next to PAN-4360.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1571",
      "rank": 439,
      "size": "S",
      "importance": "medium",
      "score": 54,
      "condition": "ok",
      "dependsOn": [],
      "why": "Large multi-line pastes (handoff docs) land unsubmitted",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1565",
      "rank": 440,
      "size": "S",
      "importance": "medium",
      "score": 54,
      "condition": "ok",
      "dependsOn": [],
      "why": "Defensive mitigation: auto-recover conversations poisoned by Claude Code thinking-block resume 400 (upstream #63147)",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5312",
      "rank": 441,
      "size": "S",
      "importance": "medium",
      "score": 54,
      "condition": "ok",
      "dependsOn": [],
      "why": "Quality-gate admission: a head that can never fit alone serializes every gate behind it.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5982",
      "rank": 441,
      "size": "S",
      "importance": "medium",
      "score": 52,
      "condition": "ok",
      "dependsOn": [],
      "why": "Fly remote start dies on a transient exec 408 during machine setup: no step label, no retry, no progress in the spawn log.",
      "rationale": "New bug: one retry of a Fly exec 408 and step labels would have saved the PAN-5960 remote start; placed with the remote-execution work.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5241",
      "rank": 442,
      "size": "L",
      "importance": "medium",
      "score": 54,
      "condition": "ok",
      "dependsOn": [],
      "why": "Spill work agents to linked machines, then Fly, when this machine is full, up to operator caps.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1449",
      "rank": 445,
      "size": "S",
      "importance": "medium",
      "score": 54,
      "condition": "ok",
      "dependsOn": [],
      "why": "Memory extraction still failing; the live symptom PAN-4370 closed and PAN-4374 adds a working provider; layout half remains",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5180",
      "rank": 447,
      "size": "M",
      "importance": "medium",
      "score": 52,
      "condition": "ok",
      "dependsOn": [],
      "why": "Tab-open REST burst (~45 requests) delays every client 1.0-1.4 s; uncached prerequisite and status probes.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5562",
      "rank": 447,
      "size": "M",
      "importance": "medium",
      "score": 52,
      "condition": "ok",
      "dependsOn": [],
      "why": "pan cost today/week/month/report read dead per-day files and print $0; budgets never accrue; Costs page Event Count wrong.",
      "rationale": "New bug found while planning the costs docs (PAN-5475): four concrete defects with code paths and expected fixes; banded with medium dashboard fixes.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5576",
      "rank": 447,
      "size": "S",
      "importance": "medium",
      "score": 52,
      "condition": "ok",
      "dependsOn": [],
      "why": "Moonshine, the default dictation provider, has no sidecar on npm installs; pan install builds only in a source checkout.",
      "rationale": "New: default composer dictation fails for every npm install user, so it ranks with the other npm-install breakages.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5264",
      "rank": 448,
      "size": "M",
      "importance": "medium",
      "score": 50,
      "condition": "ok",
      "dependsOn": [],
      "why": "Attribute the app-rest GitHub caller (1,422 untraced App REST calls/hour), then cut the largest path.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5440",
      "rank": 450,
      "size": "L",
      "importance": "medium",
      "score": 44,
      "condition": "ok",
      "dependsOn": [],
      "why": "React Compiler burn-down for all remaining components: 78 skips in 42 files, 288 memo sites. Largest group; do last.",
      "rationale": "PAN-4561 merged on 2026-11-16 (adding Modal.tsx to this group's baseline); unblocked but stays last of the burn-down groups by design.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5557",
      "rank": 451,
      "size": "S",
      "importance": "medium",
      "score": 50,
      "condition": "ok",
      "dependsOn": [],
      "why": "pan up on Linux treats the overdeck CLI in ~/.local/bin as the desktop app, prints a false launch and skips its own startup path.",
      "rationale": "New bug found while planning PAN-5473; misleading output but no outage, so banded beside the desktop-app docs work.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3616",
      "rank": 452,
      "size": "S",
      "importance": "medium",
      "score": 54,
      "condition": "ok",
      "dependsOn": [],
      "why": "Planned deploy restarts show the alarm-toned Reconnecting banner; use the lifecycle signal for calm 'updating' copy.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5556",
      "rank": 452,
      "size": "M",
      "importance": "medium",
      "score": 48,
      "condition": "ok",
      "dependsOn": [],
      "why": "Desktop app tray status, six notification switches, Open Workspace menu and Linux launch-at-login are dead controls; fix or hide.",
      "rationale": "New bug found while planning PAN-5473; four dead desktop controls, banded beside the desktop-app docs work.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5322",
      "rank": 454,
      "size": "S",
      "importance": "medium",
      "score": 48,
      "condition": "ok",
      "dependsOn": [],
      "why": "CodeRabbit follow-up on PR #5319: unguarded identifier.toUpperCase(), modal focus, needs-you rows that open nothing.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5317",
      "rank": 455,
      "size": "S",
      "importance": "medium",
      "score": 48,
      "condition": "ok",
      "dependsOn": [],
      "why": "CodeRabbit follow-up on PR #5127: route live Codex app-server sends correctly; no replayable mail for keyed sends.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5565",
      "rank": 455,
      "size": "XS",
      "importance": "medium",
      "score": 44,
      "condition": "ok",
      "dependsOn": [],
      "why": "CodeRabbit follow-up on merged PAN-5541: close only the answered request; keep seeded queries fresh in a test.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5988",
      "rank": 455,
      "size": "XS",
      "importance": "medium",
      "score": 48,
      "condition": "ok",
      "dependsOn": [],
      "why": "4 Minor CodeRabbit findings on merged PAN-5974 PR #5984: 2 watchdog.ts (overlap PAN-5987 item 2), 2 docs wording.",
      "rationale": "New CodeRabbit follow-up; its two watchdog.ts findings overlap PAN-5987 and are best fixed in the same change.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6166",
      "rank": 455,
      "size": "XS",
      "importance": "medium",
      "score": 46,
      "condition": "ok",
      "dependsOn": [],
      "why": "2 Minor CodeRabbit findings on merged PAN-6144 PR #6163: plan-run name mismatch, journal read failure hiding turn-end item.",
      "rationale": "New CodeRabbit follow-up on the merged false Needs-you fix; both findings can still mis-report planner turn-end state, so it ranks beside comparable minor follow-ups.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6216",
      "rank": 455,
      "size": "XS",
      "importance": "medium",
      "score": 46,
      "condition": "ok",
      "dependsOn": [],
      "why": "2 Minor CodeRabbit findings on merged PAN-6212 reconciler fix: eventsImported undercount, oversized unterminated last line unreported.",
      "rationale": "New auto-filed CodeRabbit follow-up on the merged cost reconciler fix; two Minor reporting gaps, ranked beside comparable minor follow-ups such as PAN-6166.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6323",
      "rank": 455,
      "size": "S",
      "importance": "medium",
      "score": 46,
      "condition": "ok",
      "dependsOn": [],
      "why": "7 Minor CodeRabbit findings on merged PAN-6315 PR #6322: trace coverage may read a different PRD, AC-failure text omits trailers.",
      "rationale": "New follow-up ranked with the other minor CodeRabbit leftovers: all seven findings are Minor and advisory, though two touch plan-finalize PRD lookup.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5560",
      "rank": 456,
      "size": "S",
      "importance": "medium",
      "score": 46,
      "condition": "ok",
      "dependsOn": [],
      "why": "pan docs reindex ignores docs.* config and, from an npm install, silently overwrites a full index with a partial corpus.",
      "rationale": "New bug found while writing PAN-5482 docs; self-contained CLI fix with clear expected behavior, banded with docs-adjacent medium work.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5903",
      "rank": 456,
      "size": "M",
      "importance": "medium",
      "score": 48,
      "condition": "ok",
      "dependsOn": [],
      "why": "Resources: close one agentless pane or all idle ones via the action door; bulk close skips unknown-children panes.",
      "rationale": "Rank unchanged: dependency PAN-5845 (the Resources action door) merged as #5920 and is dropped.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2976",
      "rank": 457,
      "size": "L",
      "importance": "medium",
      "score": 54,
      "condition": "ok",
      "dependsOn": [],
      "why": "Generalize the ACP harness to any capability-passing ACP CLI: named adapters plus a config-declared custom-agent escape hatch.",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-1444",
      "rank": 458,
      "size": "S",
      "importance": "medium",
      "score": 53,
      "condition": "ok",
      "dependsOn": [],
      "why": "Follow-up to PAN-1416: dashboard port lockfile + pan doctor multi-instance check",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5981",
      "rank": 458,
      "size": "S",
      "importance": "medium",
      "score": 46,
      "condition": "ok",
      "dependsOn": [],
      "why": "Resources page prices every Fly Machine 'not measured': priceFlyMachine is still a stub after PAN-5841 added the price table.",
      "rationale": "New bug: a small wiring fix that makes the paid-resources band show real Fly prices; placed beside the other Resources page paid-band items.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2469",
      "rank": 459,
      "size": "S",
      "importance": "medium",
      "score": 53,
      "condition": "ok",
      "dependsOn": [],
      "why": "Assembly landed (mergeReadySlots + finalization); remaining: alarm when all slots merged but no review requested. Swarm dormant.",
      "rationale": "Demoted from 277 to 443: most of the assembly owner landed and pan swarm is dormant post-Cut (foreman is the default parallel path), leaving only a safety-net alarm.",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-5905",
      "rank": 459,
      "size": "S",
      "importance": "medium",
      "score": 47,
      "condition": "ok",
      "dependsOn": [],
      "why": "Resources paid band: Stop and Destroy a Fly Machine through the existing Fly door; merge-run refusal applies.",
      "rationale": "Rank unchanged: dependency PAN-5845 (the Resources action door) merged as #5920 and is dropped.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1433",
      "rank": 460,
      "size": "S",
      "importance": "medium",
      "score": 53,
      "condition": "ok",
      "dependsOn": [],
      "why": "Conversation agents can leave host main repo in abandoned git rebase state for hours",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5906",
      "rank": 460,
      "size": "L",
      "importance": "medium",
      "score": 50,
      "condition": "ok",
      "dependsOn": [
        "PAN-5903",
        "PAN-5905"
      ],
      "why": "Resources: per-issue Release everything, merge-guarded stack actions, bulk select; also deletes duplicate Stacks and dead row list.",
      "rationale": "Moved up from 470 to 459, right after its last dependency PAN-5905: the 2026-12-03 body adds an operator-reported fix, deleting the duplicate Stacks section and the dead ungrouped container rows that repeat each issue's holdings.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1416",
      "rank": 461,
      "size": "S",
      "importance": "medium",
      "score": 53,
      "condition": "ok",
      "dependsOn": [],
      "why": "Workspace-spawned dashboards must never claim the canonical dashboard port",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-5582",
      "rank": 461,
      "size": "S",
      "importance": "medium",
      "score": 45,
      "condition": "ok",
      "dependsOn": [],
      "why": "11 CodeRabbit doc findings on merged PAN-5500 PR #5581; 1 Major: push-notifications must enable token sign-in before manual Serve.",
      "rationale": "New issue: advisory CodeRabbit follow-up on Anywhere docs pages from PAN-5500; docs-only fixes, ranked beside the in-flight PAN-5500 audit that touches the same pages.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5904",
      "rank": 461,
      "size": "M",
      "importance": "medium",
      "score": 46,
      "condition": "ok",
      "dependsOn": [],
      "why": "Resources System section plus operator-confirmed Kill / Kill tree for unowned host processes, pid bound to start time.",
      "rationale": "Rank unchanged: dependency PAN-5845 (the Resources action door) merged as #5920 and is dropped.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5946",
      "rank": 461,
      "size": "M",
      "importance": "medium",
      "score": 46,
      "condition": "ok",
      "dependsOn": [],
      "why": "CodeRabbit follow-up on merged PAN-5847 (PR #5944): 18 minor findings, incl. compaction dropping appends and stale refresh races.",
      "rationale": "New issue: advisory findings on the merged Resources history work; a few (compaction snapshot, overlapping refreshes) are real correctness bugs, so it ranks with other multi-finding CodeRabbit follow-ups.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4151",
      "rank": 463,
      "size": "L",
      "importance": "medium",
      "score": 46,
      "condition": "needs-refinement",
      "dependsOn": [],
      "why": "Deferred remainder of PAN-3822/#4067: GitLab MR sync, PR page + search, handoff link copy, diffstat, link-dialog a11y, sync throttle",
      "rationale": "Its prerequisite PAN-3822 (PR-to-conversation linking) closed, so the dependency is dropped; rank holds because the deferred scope still needs refinement.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1330",
      "rank": 464,
      "size": "S",
      "importance": "medium",
      "score": 52,
      "condition": "ok",
      "dependsOn": [],
      "why": "CLI cannot address planning-*/specialist-* sessions",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1173",
      "rank": 467,
      "size": "S",
      "importance": "medium",
      "score": 52,
      "condition": "ok",
      "dependsOn": [],
      "why": "pan show <bare-number> derives wrong agent ID for PAN-prefixed issues",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3354",
      "rank": 469,
      "size": "XS",
      "importance": "medium",
      "score": 52,
      "condition": "ok",
      "dependsOn": [],
      "why": "The archive write door accepts kind=main, hiding a project's singleton workspace with no unarchive affordance in the UI.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3178",
      "rank": 470,
      "size": "XL",
      "importance": "medium",
      "score": 52,
      "condition": "ok",
      "dependsOn": [],
      "why": "Make worktrees and diffs first class: +/- badge, dedicated Changes surface, conversation worktrees. PRD and mockup exist.",
      "rationale": "A 2026-10-03 comment adds a requirement to diff two arbitrary refs in a local repo with no remote or PR; scope grows but impact relative to the backlog is unchanged, so rank 455 holds.",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-5571",
      "rank": 470,
      "size": "XS",
      "importance": "medium",
      "score": 50,
      "condition": "ok",
      "dependsOn": [],
      "why": "Archived (N) expander never renders: list fetch omits includeArchived, so archived workspaces vanish with no UI way back.",
      "rationale": "New issue; ranked beside PAN-3354 (archive door with no unarchive path), a related small archive-visibility bug.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3017",
      "rank": 471,
      "size": "S",
      "importance": "medium",
      "score": 52,
      "condition": "ok",
      "dependsOn": [],
      "why": "The issue-page UAT panel renders only inline actions, so restart/rebuild/stop are unreachable outside the rail's context menu.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5174",
      "rank": 472,
      "size": "XS",
      "importance": "medium",
      "score": 56,
      "condition": "ok",
      "dependsOn": [],
      "why": "Flaky CI test: share/rate-limit.test.ts flips 201/429 under CI timing; quarantine or make deterministic.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3873",
      "rank": 473,
      "size": "M",
      "importance": "medium",
      "score": 52,
      "condition": "ok",
      "dependsOn": [],
      "why": "GitHub event delivery: support gh webhook forward alongside smee with guided setup, settings exposure, and docs",
      "rationale": "New this run: medium/52 — GitHub event delivery: support gh webhook forward alongside smee with guided setup, settings exposure, and docs.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5346",
      "rank": 474,
      "size": "S",
      "importance": "medium",
      "score": 52,
      "condition": "ok",
      "dependsOn": [],
      "why": "Auth docs misstate #overdeck_token delivery, the Origin rule and 401 troubleshooting; PAN-5344 fix has landed.",
      "rationale": "Its only dependency, PAN-5344, closed as completed, so the dependency edge is dropped; rank holds with the other medium docs-accuracy work.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1150",
      "rank": 475,
      "size": "S",
      "importance": "medium",
      "score": 51,
      "condition": "ok",
      "dependsOn": [],
      "why": "Settings: \"Anthropic is not configured\" warning persists in Model Routing after claude /login (Provider tab disagrees)",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1149",
      "rank": 476,
      "size": "S",
      "importance": "medium",
      "score": 51,
      "condition": "ok",
      "dependsOn": [],
      "why": "v0.9.3 upgraders: stale workhorses.mid: claude-sonnet-4-7 in config.yaml keeps breaking Model Routing saves",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1129",
      "rank": 478,
      "size": "S",
      "importance": "medium",
      "score": 51,
      "condition": "ok",
      "dependsOn": [],
      "why": "Review-request route pushes wrong branch name: 'feature/977' instead of 'feature/pan-977'",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1128",
      "rank": 479,
      "size": "S",
      "importance": "medium",
      "score": 51,
      "condition": "ok",
      "dependsOn": [],
      "why": "Channels: spurious 'no MCP server configured with that name' banner at conversation startup",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1113",
      "rank": 480,
      "size": "S",
      "importance": "medium",
      "score": 51,
      "condition": "ok",
      "dependsOn": [],
      "why": "Conversations sidebar lets you message review-specialist sessions, which derails them silently",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1068",
      "rank": 481,
      "size": "S",
      "importance": "medium",
      "score": 51,
      "condition": "ok",
      "dependsOn": [],
      "why": "PAN-1048 deferred findings: security, correctness, and model validation gaps",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3938",
      "rank": 482,
      "size": "M",
      "importance": "medium",
      "score": 45,
      "condition": "needs-refinement",
      "dependsOn": [],
      "why": "Run Muse Spark under Claude Code via cliproxy — only the paid Zen model is routable; free tier is OpenCode-client gated; needs credit…",
      "rationale": "Operator decision needed on paying for Zen credit before this is worth wiring; the free model cannot be reached outside the OpenCode client.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-932",
      "rank": 484,
      "size": "S",
      "importance": "medium",
      "score": 50,
      "condition": "ok",
      "dependsOn": [],
      "why": "pan done: polyrepo uncommitted changes check + existing MR handling",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5497",
      "rank": 485,
      "size": "S",
      "importance": "medium",
      "score": 40,
      "condition": "ok",
      "dependsOn": [],
      "why": "Follow-up: accept pack groups in pan skills add, add_skills and the Add skills dialog; PAN-5464 and PAN-5465 merged.",
      "rationale": "Unblocked: PAN-5464 (#5507) and PAN-5465 (#5509) both merged on 2026-11-17, so it can start; rank and score hold, since the merge changes readiness, not impact. Dependencies PAN-5464, PAN-5465 closed, so they are dropped from dependsOn; the rank stays because it already reflects the unblocked work.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-927",
      "rank": 485,
      "size": "M",
      "importance": "medium",
      "score": 50,
      "condition": "ok",
      "dependsOn": [],
      "why": "Rewrite containerize route: dead code, orphan processes, no pending-op tracking",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-5894",
      "rank": 487,
      "size": "M",
      "importance": "medium",
      "score": 44,
      "condition": "ok",
      "dependsOn": [],
      "why": "Show Fly compute cost on the Costs page and per-issue cost views; mockup first; PAN-5841 (compute cost API) closed.",
      "rationale": "PAN-5841 (compute cost API) closed, so this UI half is unblocked; rank stays inside the Fly cost cluster.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5895",
      "rank": 488,
      "size": "S",
      "importance": "medium",
      "score": 42,
      "condition": "ok",
      "dependsOn": [],
      "why": "Find Fly machines Overdeck never started and report them as unattributed compute cost; PAN-5841 closed.",
      "rationale": "PAN-5841 (compute observer) closed, so this extension is unblocked; rank stays right behind the UI half PAN-5894.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3732",
      "rank": 490,
      "size": "S",
      "importance": "medium",
      "score": 50,
      "condition": "ok",
      "dependsOn": [],
      "why": "Codex handoff serializes a large rollout twice (~286MB peak RSS on 50MB); serialize once or stream.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3700",
      "rank": 491,
      "size": "M",
      "importance": "medium",
      "score": 50,
      "condition": "ok",
      "dependsOn": [],
      "why": "pan acp serve would let Zed and other ACP clients drive Overdeck conversations through canonical doors. PRD written.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5907",
      "rank": 491,
      "size": "M",
      "importance": "medium",
      "score": 42,
      "condition": "ok",
      "dependsOn": [
        "PAN-5903",
        "PAN-5904",
        "PAN-5905",
        "PAN-5906",
        "PAN-5897"
      ],
      "why": "Resources Needs-attention section; each entry opens its action's confirmation. Last of the action children.",
      "rationale": "Rank unchanged: dependency PAN-5845 (the Resources action door) merged as #5920 and is dropped.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3132",
      "rank": 492,
      "size": "M",
      "importance": "medium",
      "score": 50,
      "condition": "ok",
      "dependsOn": [],
      "why": "xBRIEF v0.9 agentic dispatch fields are half-adopted as a behavior accident; make difficulty/filesScope/verifyCommands a contract.",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-3290",
      "rank": 492,
      "size": "XS",
      "importance": "medium",
      "score": 50,
      "condition": "ok",
      "dependsOn": [],
      "why": "xBRIEF items can carry empty metadata.traces, so docs items sit unanchored in the requirement traceability graph.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3909",
      "rank": 494,
      "size": "M",
      "importance": "medium",
      "score": 50,
      "condition": "needs-refinement",
      "dependsOn": [],
      "why": "One agents read door (operator-directed); the cut deleted the agents table and made liveness.ts canonical — re-scope what remains",
      "rationale": "Triage: the agents SQLite table is gone but read-model.ts agentsById may still be a second door beside AgentsResolver; verify before treating as resolved. Rank held.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2659",
      "rank": 495,
      "size": "S",
      "importance": "medium",
      "score": 48,
      "condition": "ok",
      "dependsOn": [],
      "why": "acquireRecordLock survives for the planning auto-start consent lock; an ownerless lock after a crash is never reclaimed.",
      "rationale": "Rank changed from 833 to 479: the rescope comment shows fs-lock.ts was not deleted and still guards auto-spawn-consent, so the crash-orphan hazard is live and the stale verdict is reversed.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3831",
      "rank": 496,
      "size": "S",
      "importance": "medium",
      "score": 50,
      "condition": "ok",
      "dependsOn": [],
      "why": "Model picker: gray out models whose provider has no API key or subscription login (per-provider readiness resolver)",
      "rationale": "New this run: medium/50 — Model picker: gray out models whose provider has no API key or subscription login (per-provider readiness resolver).",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-538",
      "rank": 498,
      "size": "S",
      "importance": "medium",
      "score": 49,
      "condition": "ok",
      "dependsOn": [],
      "why": "pan reload freshness guard must also verify the frontend bundle",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-1164",
      "rank": 499,
      "size": "M",
      "importance": "medium",
      "score": 48,
      "condition": "ok",
      "dependsOn": [],
      "why": "Conversation diff summaries update live over WebSocket (drop 5s polling)",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-3563",
      "rank": 500,
      "size": "S",
      "importance": "medium",
      "score": 50,
      "condition": "needs-refinement",
      "dependsOn": [],
      "why": "pan unstick is gone; verify whether a spawned-but-never-briefed role agent can still read as running forever under liveness.ts",
      "rationale": "Triage: pan unstick is gone, but the invisible zombie role agent (prompt never delivered, state says running) is a liveness-detection gap that may persist under deacon-lite/liveness.ts. Raised from the tail to medium.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1041",
      "rank": 501,
      "size": "M",
      "importance": "medium",
      "score": 48,
      "condition": "ok",
      "dependsOn": [],
      "why": "Audit and consolidate REMOTE/LOCAL gates in work-agent prompt template",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-924",
      "rank": 502,
      "size": "L",
      "importance": "medium",
      "score": 48,
      "condition": "needs-refinement",
      "dependsOn": [],
      "why": "Spike: evaluate GitNexus for Panopticon integration",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-4568",
      "rank": 504,
      "size": "XS",
      "importance": "medium",
      "score": 46,
      "condition": "ok",
      "dependsOn": [],
      "why": "Codex sub-agent turn start shows thread: not sub: label; adoption lands one frame late. PAN-4563 replay test has landed.",
      "rationale": "Cosmetic pane mislabel of a Codex sub-agent turn start; owner turn state stays correct. Its prerequisite PAN-4563 (replay fixture and test) merged in #4576, so the dependency is cleared; rank is unchanged because the issue stays low-impact cosmetic work beside PAN-3770.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3530",
      "rank": 506,
      "size": "S",
      "importance": "medium",
      "score": 48,
      "condition": "ok",
      "dependsOn": [],
      "why": "Four God View components poll on 30s timers instead of the documented /ws/rpc event contract.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3131",
      "rank": 507,
      "size": "L",
      "importance": "medium",
      "score": 48,
      "condition": "ok",
      "dependsOn": [],
      "why": "Support xBRIEF planRef sharding so a 1.1MB/227-item plan stops making every finalize failure whole-plan-fatal.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3057",
      "rank": 509,
      "size": "S",
      "importance": "medium",
      "score": 40,
      "condition": "needs-refinement",
      "dependsOn": [],
      "why": "Compaction tracking is gone; remaining bug = GPT-5.6 context window declared twice (372K vs 150K); verify separately",
      "rationale": "Triage: Overdeck no longer tracks compaction state, so the \"invisible to every recovery path\" half no longer applies; the double-declared context window is an independent bug. Score trimmed; rank held.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3892",
      "rank": 510,
      "size": "M",
      "importance": "medium",
      "score": 48,
      "condition": "needs-refinement",
      "dependsOn": [],
      "why": "Substrate review follow-ups deferred from PAN-3845 (minor findings, config clear-sentinel); split into workable items",
      "rationale": "New this run: medium/48 — Substrate review follow-ups deferred from PAN-3845 (minor findings, config clear-sentinel); split into workable items.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-863",
      "rank": 512,
      "size": "M",
      "importance": "medium",
      "score": 47,
      "condition": "ok",
      "dependsOn": [],
      "why": "One-shot sweep of stale feature branches and worktrees predating the reaper",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-817",
      "rank": 513,
      "size": "M",
      "importance": "medium",
      "score": 47,
      "condition": "ok",
      "dependsOn": [],
      "why": "Improve planning dialog layout and content fit",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-646",
      "rank": 517,
      "size": "XS",
      "importance": "medium",
      "score": 47,
      "condition": "needs-refinement",
      "dependsOn": [],
      "why": "Cancel no longer clears beads or a record; a Recover workflow now means reopening the tracker issue and re-planning",
      "rationale": "Triage: recover = reopen + re-plan under the derived model. Rank held.",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-532",
      "rank": 518,
      "size": "M",
      "importance": "medium",
      "score": 47,
      "condition": "ok",
      "dependsOn": [],
      "why": "Per-project and per-issue model overrides for pipeline roles",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-2626",
      "rank": 521,
      "size": "M",
      "importance": "medium",
      "score": 46,
      "condition": "ok",
      "dependsOn": [],
      "why": "allow composer model switching within the same model family (e.g. Sonnet → Fable)",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5231",
      "rank": 522,
      "size": "S",
      "importance": "medium",
      "score": 46,
      "condition": "ok",
      "dependsOn": [],
      "why": "Explorer: retrying Send through pipeline after a partial failure creates a second issue and branch.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5575",
      "rank": 522,
      "size": "S",
      "importance": "medium",
      "score": 45,
      "condition": "ok",
      "dependsOn": [],
      "why": "TTS Voice Map and Utterance Templates offer 10 event keys nothing emits; mapped voices and templates never apply.",
      "rationale": "New: inert TTS settings keys found while planning PAN-5481; ranked with the other voice bugs.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5574",
      "rank": 523,
      "size": "S",
      "importance": "medium",
      "score": 44,
      "condition": "ok",
      "dependsOn": [],
      "why": "Settings TTS Rate is sent to the Qwen3-TTS daemon, which ignores it; fix in the daemon or remove the control.",
      "rationale": "New: a dead TTS setting found while planning PAN-5481; ranked with the other voice bugs.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2625",
      "rank": 524,
      "size": "XS",
      "importance": "medium",
      "score": 46,
      "condition": "ok",
      "dependsOn": [],
      "why": "auto-run /pan-new-project on project creation + setup banner, checklist, teaching empty states, and a guided demo issue",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5577",
      "rank": 524,
      "size": "S",
      "importance": "medium",
      "score": 44,
      "condition": "ok",
      "dependsOn": [],
      "why": "Settings Voice input device, output device and volume are saved to localStorage but nothing reads them.",
      "rationale": "New: three inert Voice settings rows found while planning PAN-5481; ranked with the other voice bugs.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2582",
      "rank": 526,
      "size": "M",
      "importance": "medium",
      "score": 46,
      "condition": "ok",
      "dependsOn": [],
      "why": "show slot assignments on the vBRIEF DAG + unify swarm/tiered terminology (Lead/Crew or Trunk/Lanes)",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-2566",
      "rank": 527,
      "size": "L",
      "importance": "medium",
      "score": 46,
      "condition": "ok",
      "dependsOn": [],
      "why": "Triage list of genuine Traycer capability gaps; a container for child issues, not directly workable.",
      "rationale": "Marked as an epic this pass: the body states plainly that it tracks gaps and that each item pursued gets its own child issue, so it is a container rather than work. It has no checkbox task list, so no contains edges are asserted. Rank preserved. Planning set to skip so the container is never picked up as work.",
      "gate": "blocked",
      "planning": "skip",
      "isEpic": true
    },
    {
      "issue": "PAN-2565",
      "rank": 528,
      "size": "M",
      "importance": "medium",
      "score": 46,
      "condition": "ok",
      "dependsOn": [],
      "why": "Multi-agent conversations: N agent sessions in one task surface with agent-to-agent messaging",
      "rationale": "Body updated since the last pass; no delta justified a rank change.",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-3735",
      "rank": 529,
      "size": "S",
      "importance": "medium",
      "score": 46,
      "condition": "ok",
      "dependsOn": [],
      "why": "Sandboxed pan CLI reports 'dashboard down, run pan up' when the real cause is no network; sends agents down the wrong path.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3054",
      "rank": 531,
      "size": "M",
      "importance": "medium",
      "score": 46,
      "condition": "ok",
      "dependsOn": [],
      "why": "Benchmark matrix, redesigned 2026-09-29 as E6 of the model-routing PRD; its medians feed PAN-4364 and PAN-4367",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2977",
      "rank": 532,
      "size": "M",
      "importance": "medium",
      "score": 46,
      "condition": "ok",
      "dependsOn": [
        "PAN-2976"
      ],
      "why": "Settings surface that detects installed ACP CLIs, renders the capability checklist, and guides login without a manual terminal.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2557",
      "rank": 533,
      "size": "M",
      "importance": "medium",
      "score": 45,
      "condition": "ok",
      "dependsOn": [],
      "why": "project-level 'Restart All' context action",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3772",
      "rank": 537,
      "size": "XS",
      "importance": "medium",
      "score": 45,
      "condition": "ok",
      "dependsOn": [],
      "why": "Conv view renders Claude Code's synthetic 'no visible output' nudge as an operator message; should read as plumbing.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3853",
      "rank": 538,
      "size": "S",
      "importance": "medium",
      "score": 45,
      "condition": "needs-refinement",
      "dependsOn": [],
      "why": "Review synthesizer self-declared an operator override; that override door was deleted by the cut — verify on the PR-review path",
      "rationale": "New this run: medium/45 — Review synthesizer self-declared an operator override; that override door was deleted by the cut — verify on the PR-review path.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3830",
      "rank": 539,
      "size": "S",
      "importance": "medium",
      "score": 45,
      "condition": "ok",
      "dependsOn": [],
      "why": "OpenCode provider: curate picker models via Settings favorites (OpenRouter pattern) instead of listing every discovered model",
      "rationale": "New this run: medium/45 — OpenCode provider: curate picker models via Settings favorites (OpenRouter pattern) instead of listing every discovered model.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4924",
      "rank": 540,
      "size": "S",
      "importance": "medium",
      "score": 45,
      "condition": "ok",
      "dependsOn": [],
      "why": "linked-machines.mdx promises switch model for running conversations; dashboard disables it. Fix docs or add the control.",
      "rationale": "New issue since the prior run: a docs-versus-UI mismatch found while filming the Anywhere video; it takes free rank 523 beside the related composer model-switching work (PAN-2626) so no other node moves.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4367",
      "rank": 541,
      "size": "M",
      "importance": "medium",
      "score": 48,
      "condition": "ok",
      "dependsOn": [],
      "why": "Replace inherited capability scores for Sonnet 5.5, GPT-6 Sol/Luna with measured ones; eval harness has closed",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2443",
      "rank": 542,
      "size": "M",
      "importance": "medium",
      "score": 44,
      "condition": "ok",
      "dependsOn": [],
      "why": "OpenTelemetry GenAI semconv",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-2442",
      "rank": 543,
      "size": "M",
      "importance": "medium",
      "score": 44,
      "condition": "ok",
      "dependsOn": [],
      "why": "Agent Client Protocol (ACP) as Overdeck's structured control plane",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-2409",
      "rank": 544,
      "size": "M",
      "importance": "medium",
      "score": 44,
      "condition": "ok",
      "dependsOn": [],
      "why": "enforce the workspace boundary",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-5145",
      "rank": 545,
      "size": "S",
      "importance": "medium",
      "score": 44,
      "condition": "ok",
      "dependsOn": [],
      "why": "CLIProxy oauth-model-alias hides gpt-6-sol, gpt-5.6-terra and gpt-5.6-luna by their own ids on claude-code.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5201",
      "rank": 546,
      "size": "XL",
      "importance": "medium",
      "score": 44,
      "condition": "ok",
      "dependsOn": [],
      "why": "Speaker-aware STT: diarizing engines (Speechmatics, AssemblyAI, Muse, Voxtral, NeMo) and one VoiceSettings contract.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2392",
      "rank": 547,
      "size": "M",
      "importance": "medium",
      "score": 44,
      "condition": "needs-refinement",
      "dependsOn": [],
      "why": "Standing Crew survives; panel becomes a cost view from cost_events + tier-metrics; verdict/escalation columns need a new source.",
      "rationale": "Rank held; triage confirmed the tier feature is live but the verdict/escalation data sources were cut, so it still needs refinement.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2335",
      "rank": 548,
      "size": "XS",
      "importance": "medium",
      "score": 44,
      "condition": "ok",
      "dependsOn": [],
      "why": "chore: review the full open backlog for junk/stale/nonsensical issues",
      "gate": "blocked",
      "planning": "skip"
    },
    {
      "issue": "PAN-3767",
      "rank": 550,
      "size": "S",
      "importance": "medium",
      "score": 44,
      "condition": "ok",
      "dependsOn": [],
      "why": "Model switch could hang at 'Saving…'; onError toast landed, remaining work is reproducing the hang on a healthy server.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3615",
      "rank": 551,
      "size": "S",
      "importance": "medium",
      "score": 44,
      "condition": "needs-refinement",
      "dependsOn": [],
      "why": "TTS silent 9+ days from four stacked failures; three already fixed, only follow-ups remain — rescope to what is left.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3558",
      "rank": 552,
      "size": "S",
      "importance": "medium",
      "score": 44,
      "condition": "ok",
      "dependsOn": [],
      "why": "Subagent rail shows no model or provider, so mixed-model orchestration needs a transcript open per row to see what it is running.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3058",
      "rank": 555,
      "size": "M",
      "importance": "medium",
      "score": 44,
      "condition": "ok",
      "dependsOn": [],
      "why": "Ship named crew presets that populate the whole tiered_execution block so operators don't hand-build the crew table.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2288",
      "rank": 556,
      "size": "L",
      "importance": "medium",
      "score": 43,
      "condition": "ok",
      "dependsOn": [],
      "why": "tmux managed-server: lossless auto-migration of dirty-founded servers + boot-time ensure call",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4366",
      "rank": 561,
      "size": "M",
      "importance": "medium",
      "score": 46,
      "condition": "ok",
      "dependsOn": [],
      "why": "Plan the Haiku 4.5 successor and give workhorse:cheap a consumer or drop it; gated on E4 summary-faithfulness",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5314",
      "rank": 562,
      "size": "S",
      "importance": "medium",
      "score": 42,
      "condition": "ok",
      "dependsOn": [],
      "why": "CodeRabbit follow-up on PR #5313 (CLIProxy pool): body-read timeout, cache-miss coalescing, reset timestamps.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5267",
      "rank": 563,
      "size": "S",
      "importance": "medium",
      "score": 42,
      "condition": "ok",
      "dependsOn": [],
      "why": "CodeRabbit follow-up on PR #5266: escalation limit and caching transient GraphQL errors as missing issues.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5892",
      "rank": 563,
      "size": "S",
      "importance": "medium",
      "score": 42,
      "condition": "ok",
      "dependsOn": [],
      "why": "Phone Delete account should open the web account page instead of calling DELETE /v1/account, which now 403s. Follows PR #5889.",
      "rationale": "New follow-up to PAN-5888: once PR #5889 makes the account service refuse device-token deletion, the phone's path signs out and redirects the long way round. Small, well-specified cleanup with docs and tests named, so it sits with other small medium-value follow-ups after PAN-5888 lands. Rank unchanged on 2026-12-03: PAN-5888 closed with PR #5889 merged, so the dependency is dropped and the work is unblocked.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2004",
      "rank": 564,
      "size": "M",
      "importance": "medium",
      "score": 42,
      "condition": "ok",
      "dependsOn": [],
      "why": "Resumable Planning node: double-click a planned issue's Planning to resume the planning agent",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5896",
      "rank": 565,
      "size": "S",
      "importance": "low",
      "score": 36,
      "condition": "ok",
      "dependsOn": [],
      "why": "Record Fly Sprite runtime as compute cost events; the Sprites provider (PAN-5838) has merged.",
      "rationale": "The Sprites provider PAN-5838 merged on 2026-12-03, so it is dropped from dependsOn; rank stays among the medium/low Sprites follow-ups.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5910",
      "rank": 566,
      "size": "L",
      "importance": "medium",
      "score": 40,
      "condition": "ok",
      "dependsOn": [],
      "why": "Run work agents on Fly Sprites (pan start --remote --machine sprites); split from PAN-5838, which has merged.",
      "rationale": "The Sprites provider PAN-5838 merged on 2026-12-03, so it is dropped from dependsOn; rank stays among the medium/low Sprites follow-ups.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5912",
      "rank": 569,
      "size": "M",
      "importance": "medium",
      "score": 38,
      "condition": "ok",
      "dependsOn": [],
      "why": "Dashboard and doctor surfaces for Sprites: add-Sprite dialog, machine picker option, paid band, doctor token row.",
      "rationale": "The Sprites provider PAN-5838 merged on 2026-12-03, so it is dropped from dependsOn; rank stays among the medium/low Sprites follow-ups.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1967",
      "rank": 570,
      "size": "M",
      "importance": "medium",
      "score": 41,
      "condition": "needs-refinement",
      "dependsOn": [],
      "why": "Flywheel must re-validate (re-plan) pre-cutover plans before implementing them",
      "rationale": "Triage: references the earlier rename and old vBRIEFs; pan start's planning gate already re-plans stale specs — verify the concern against that flow. Rank held.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1965",
      "rank": 571,
      "size": "M",
      "importance": "medium",
      "score": 41,
      "condition": "ok",
      "dependsOn": [],
      "why": "Project pipeline view: true-state buckets + lens reconciliation (pipeline as exception queue)",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1937",
      "rank": 572,
      "size": "M",
      "importance": "medium",
      "score": 41,
      "condition": "ok",
      "dependsOn": [],
      "why": "feat: data export",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1926",
      "rank": 573,
      "size": "M",
      "importance": "medium",
      "score": 41,
      "condition": "ok",
      "dependsOn": [],
      "why": "--big flag to lift strike's precision-only scope guard (operator-authorized larger strikes)",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1916",
      "rank": 574,
      "size": "M",
      "importance": "medium",
      "score": 41,
      "condition": "ok",
      "dependsOn": [],
      "why": "configurable web search providers (Exa, Tavily, Brave, Perplexity)",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1854",
      "rank": 575,
      "size": "M",
      "importance": "medium",
      "score": 40,
      "condition": "ok",
      "dependsOn": [],
      "why": "Define handoff strategy for large conversations: external vs source authoring + tail-biased read",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1853",
      "rank": 576,
      "size": "M",
      "importance": "medium",
      "score": 40,
      "condition": "ok",
      "dependsOn": [],
      "why": "Surface a transcript-size warning on growing conversations (2 MB warn / 10 MB strong-nudge tiers)",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1852",
      "rank": 577,
      "size": "XS",
      "importance": "medium",
      "score": 40,
      "condition": "ok",
      "dependsOn": [],
      "why": "Capability-tiered work-agent model selection: difficulty→capability-floor routing from benchmark-anchored eval data",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-1844",
      "rank": 578,
      "size": "M",
      "importance": "medium",
      "score": 40,
      "condition": "ok",
      "dependsOn": [],
      "why": "Deep-linkable Command Deck: reflect selected issue/agent in the browser URL + make activity notifications link to the specific view",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5202",
      "rank": 579,
      "size": "XL",
      "importance": "medium",
      "score": 40,
      "condition": "ok",
      "dependsOn": [
        "PAN-5201"
      ],
      "why": "Flux: experimental live meeting page capturing open items, ticket proposals and diagrams. Depends on PAN-5201.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5141",
      "rank": 580,
      "size": "M",
      "importance": "medium",
      "score": 40,
      "condition": "ok",
      "dependsOn": [],
      "why": "Reviewer pairing code: multi-day, reusable, restart-safe code so app store review can pair unattended.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1839",
      "rank": 582,
      "size": "M",
      "importance": "medium",
      "score": 40,
      "condition": "ok",
      "dependsOn": [],
      "why": "Settings → Providers: show each provider's default harness in the collapsed row (no expand needed)",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1776",
      "rank": 583,
      "size": "M",
      "importance": "medium",
      "score": 40,
      "condition": "ok",
      "dependsOn": [],
      "why": "Hot-updatable message delivery: version-stamped supervisors + server-side delivery logic",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-4409",
      "rank": 587,
      "size": "M",
      "importance": "medium",
      "score": 44,
      "condition": "ok",
      "dependsOn": [],
      "why": "okf v0.2.0 is vendored (PAN-6596 merged). Left: injector filters and trust tiers, --ingest/--lint/--review, conditional ensureMnemos.",
      "rationale": "Rank is unchanged: PAN-6596 merged, so the dependency is cleared and the remaining scope can start, but its impact still matches the medium feature work around it.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4410",
      "rank": 588,
      "size": "M",
      "importance": "medium",
      "score": 42,
      "condition": "needs-refinement",
      "dependsOn": [
        "PAN-4409"
      ],
      "why": "Migrate overdeck-knowledge to OKF v0.2; set code_repo before the first migrate or sync stays a no-op. Open: who pushes direct commits.",
      "rationale": "Rank is unchanged because it still follows PAN-4409; the edited comment adds that .okf/config.yml must set code_repo before the first migrate, which the listed work items do not mention, and who pushes direct-mode commits is still undecided, so it stays needs-refinement.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2978",
      "rank": 589,
      "size": "S",
      "importance": "medium",
      "score": 40,
      "condition": "ok",
      "dependsOn": [
        "PAN-2976",
        "PAN-2977"
      ],
      "why": "Opt-in per-agent install recipes for ACP CLIs from the setup UI; deliberately separated for its supply-chain trust decision.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4878",
      "rank": 590,
      "size": "XS",
      "importance": "low",
      "score": 30,
      "condition": "ok",
      "dependsOn": [],
      "why": "Delete dead ox curl installer in prereqs registry; PAN-4852 builds ox from the pinned fork commit, so ~/.local/bin/ox is never used.",
      "rationale": "Its blocker PAN-4852 has closed, so the dependency is cleared; rank holds because nothing else about the issue changed.",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-1754",
      "rank": 591,
      "size": "M",
      "importance": "medium",
      "score": 39,
      "condition": "ok",
      "dependsOn": [],
      "why": "surface + edit the host claude CLI default model (~/.claude/settings.json) from the Settings page",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1750",
      "rank": 593,
      "size": "M",
      "importance": "medium",
      "score": 39,
      "condition": "ok",
      "dependsOn": [],
      "why": "UAT assembly/conflict agent",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1748",
      "rank": 594,
      "size": "M",
      "importance": "medium",
      "score": 39,
      "condition": "ok",
      "dependsOn": [],
      "why": "reuse uat-assembly conflict resolutions across generations (rerere or resolution replay)",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1685",
      "rank": 596,
      "size": "XS",
      "importance": "medium",
      "score": 39,
      "condition": "ok",
      "dependsOn": [],
      "why": "Show model capability icons in conversation dialogs + complete per-model vision (supportsImages) audit",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-1657",
      "rank": 599,
      "size": "M",
      "importance": "medium",
      "score": 38,
      "condition": "ok",
      "dependsOn": [],
      "why": "feat: one-off double-check reviews with a user-specified agent/harness + settings-managed default reviewer",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1656",
      "rank": 600,
      "size": "M",
      "importance": "medium",
      "score": 38,
      "condition": "ok",
      "dependsOn": [],
      "why": "Skills page: make it a full management surface (browse, review, edit, scope, sync status)",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6420",
      "rank": 600,
      "size": "S",
      "importance": "low",
      "score": 30,
      "condition": "ok",
      "dependsOn": [],
      "why": "Design Mode Send to throws in a pane window (no DeckNavigationProvider); fix reuses PAN-6404's created-conversation message.",
      "rationale": "PAN-6404 merged (PR #6422), so this follow-up is unblocked; rank unchanged as a low-importance fix.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1655",
      "rank": 601,
      "size": "M",
      "importance": "medium",
      "score": 38,
      "condition": "ok",
      "dependsOn": [],
      "why": "Skills: scope by audience AND by agent role (conversation/work/review/ship/plan/test), sync accordingly",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6424",
      "rank": 601,
      "size": "M",
      "importance": "low",
      "score": 28,
      "condition": "ok",
      "dependsOn": [],
      "why": "Dirty pane window can't follow a dashboard restart to a new origin; carry drafts across or show a clear moved state.",
      "rationale": "PAN-6404 merged (PR #6422), so this follow-up is unblocked; rank unchanged as a low-importance fix.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1654",
      "rank": 602,
      "size": "XS",
      "importance": "medium",
      "score": 38,
      "condition": "ok",
      "dependsOn": [],
      "why": "run lint:skills from source via tsx, skip CLI dist build (salvaged from PAN-1615 workspace)",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1653",
      "rank": 603,
      "size": "XS",
      "importance": "medium",
      "score": 38,
      "condition": "ok",
      "dependsOn": [],
      "why": "batch local embedding in buildDocsIndex (salvaged from PAN-1617 workspace)",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5309",
      "rank": 604,
      "size": "S",
      "importance": "low",
      "score": 36,
      "condition": "ok",
      "dependsOn": [],
      "why": "CodeRabbit minor findings on the PAN-5283 Flywheel page redesign; verify each against main before fixing.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5308",
      "rank": 605,
      "size": "S",
      "importance": "low",
      "score": 36,
      "condition": "ok",
      "dependsOn": [],
      "why": "CodeRabbit findings on the PAN-5282 CLIProxy v8 upgrade: config-write ordering, Windows upgrade staging.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1545",
      "rank": 609,
      "size": "XS",
      "importance": "medium",
      "score": 37,
      "condition": "ok",
      "dependsOn": [],
      "why": "New Terminal button",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1542",
      "rank": 610,
      "size": "XS",
      "importance": "medium",
      "score": 37,
      "condition": "ok",
      "dependsOn": [],
      "why": "Spawn-refusal modal: render the three-button workflow on dirty-workspace 409",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1485",
      "rank": 613,
      "size": "S",
      "importance": "medium",
      "score": 32,
      "condition": "needs-refinement",
      "dependsOn": [],
      "why": "Remaining scope after #4655 auto-settle: day-10 archive + favorite clearing; close-or-keep is an operator call.",
      "rationale": "Rank unchanged; a 2026-11-02 comment confirms PAN-4655 delivers idle auto-settle, so only day-10 archive and favorite clearing remain (size M→S, score trimmed), still needs-refinement pending the operator close decision.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5578",
      "rank": 613,
      "size": "XS",
      "importance": "low",
      "score": 38,
      "condition": "ok",
      "dependsOn": [],
      "why": "pan-tts SKILL.md and EXTERNAL-EVENT-STREAM.md cite a private sidecar, port 3000, 2048-dim embeddings, stale catalog.",
      "rationale": "Rank unchanged; PAN-5481 (voice.mdx) closed, so that dependency is removed and the link target now exists.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1443",
      "rank": 615,
      "size": "M",
      "importance": "low",
      "score": 15,
      "condition": "stale",
      "dependsOn": [],
      "why": "Specs live directly under .pan/specs now; only check that no stale legacy files remain under docs/prds/",
      "rationale": "Triage: no active/completed migration step exists any more; reduced to a one-line check for leftover legacy files.",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-1442",
      "rank": 616,
      "size": "M",
      "importance": "medium",
      "score": 36,
      "condition": "ok",
      "dependsOn": [],
      "why": "Follow-up to PAN-829: voice-sampler.html cleanup in pan-tts repo",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1223",
      "rank": 618,
      "size": "M",
      "importance": "medium",
      "score": 36,
      "condition": "ok",
      "dependsOn": [],
      "why": "Auto-update for users in the field (npm + desktop binaries)",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-1165",
      "rank": 619,
      "size": "M",
      "importance": "medium",
      "score": 36,
      "condition": "ok",
      "dependsOn": [],
      "why": "Lightweight review path for small/trivial PRs",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1151",
      "rank": 620,
      "size": "XS",
      "importance": "medium",
      "score": 35,
      "condition": "ok",
      "dependsOn": [],
      "why": "Anthropic Enterprise auth: distinguish from consumer subscription for Pi+Anthropic harness gating",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4360",
      "rank": 621,
      "size": "S",
      "importance": "medium",
      "score": 44,
      "condition": "ok",
      "dependsOn": [],
      "why": "Add pan claude upgrade and offer the Claude Code upgrade in pan install / pan sync; PAN-4359 has closed",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5911",
      "rank": 621,
      "size": "M",
      "importance": "medium",
      "score": 34,
      "condition": "needs-refinement",
      "dependsOn": [],
      "why": "Park idle Sprite links so Sprites pause instead of being destroyed; several design decisions still open in the body.",
      "rationale": "The Sprites provider PAN-5838 merged on 2026-12-03, so it is dropped from dependsOn; rank stays among the medium/low Sprites follow-ups.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1037",
      "rank": 624,
      "size": "M",
      "importance": "medium",
      "score": 35,
      "condition": "ok",
      "dependsOn": [],
      "why": "Retire 'planning-' tmux prefix",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3157",
      "rank": 627,
      "size": "XS",
      "importance": "medium",
      "score": 42,
      "condition": "ok",
      "dependsOn": [],
      "why": "Rescoped: Awareness rail should show conv-flywheel as the Flywheel with its last tick (derive-status.ts) and link to /flywheel.",
      "rationale": "Rank held at 601: the rescope comment names the concrete data source (deriveFlywheelStatus/findLastTick) and target route, so condition moves from needs-refinement to ok.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5067",
      "rank": 628,
      "size": "M",
      "importance": "medium",
      "score": 54,
      "condition": "ok",
      "dependsOn": [],
      "why": "Skill overrides: bad-YAML issue file is overwritten on write (data loss), license detection gaps, Pi ignores --pack silently.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4908",
      "rank": 629,
      "size": "S",
      "importance": "low",
      "score": 34,
      "condition": "ok",
      "dependsOn": [],
      "why": "Other remote-not-enabled messages name no file and the dead verb 'pan remote setup'; reuse PAN-4905's remoteEnabledHint().",
      "rationale": "Its blocker PAN-4905 closed on 2026-11-03, so the remoteEnabledHint() helper exists; rank holds at 604 and the issue is now unblocked.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5130",
      "rank": 630,
      "size": "S",
      "importance": "medium",
      "score": 36,
      "condition": "ok",
      "dependsOn": [],
      "why": "pan project add gains --issue-prefix for any tracker; --linear-team becomes a deprecated alias. Follow-up to closed PAN-51.",
      "rationale": "New small CLI ergonomics follow-up to the now-closed PAN-51 docs issue; clear spec, low blast radius, ranked with other medium score-36 items.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-947",
      "rank": 631,
      "size": "M",
      "importance": "medium",
      "score": 35,
      "condition": "ok",
      "dependsOn": [],
      "why": "feat: project management actions in unified sidebar",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-903",
      "rank": 633,
      "size": "M",
      "importance": "medium",
      "score": 34,
      "condition": "ok",
      "dependsOn": [],
      "why": "Detect ~/.claude.json corruption on startup and surface it in the dashboard",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-901",
      "rank": 635,
      "size": "XS",
      "importance": "medium",
      "score": 34,
      "condition": "ok",
      "dependsOn": [],
      "why": "Settings: add Maintenance panel with Claude Code Organizer + Config Editor quick-launch",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4308",
      "rank": 637,
      "size": "S",
      "importance": "medium",
      "score": 38,
      "condition": "ok",
      "dependsOn": [],
      "why": "Settle reaped Fly remote transcripts into the Session Vault; PAN-4295 auto-reap landed, still blocked by PAN-2609 (engine).",
      "rationale": "Dependency PAN-4295 closed; PAN-2609 remains, so rank unchanged.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-675",
      "rank": 640,
      "size": "M",
      "importance": "medium",
      "score": 33,
      "condition": "needs-refinement",
      "dependsOn": [],
      "why": "Deacon: detect API rate-limit events, surface on dashboard, auto-restart when window resets",
      "rationale": "Triage: now covered by deacon-lite's API-error nudge routine; verify against that routine specifically. Rank held.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-654",
      "rank": 641,
      "size": "L",
      "importance": "medium",
      "score": 33,
      "condition": "ok",
      "dependsOn": [],
      "why": "Project Setup Wizard",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-649",
      "rank": 642,
      "size": "M",
      "importance": "medium",
      "score": 33,
      "condition": "ok",
      "dependsOn": [],
      "why": "Render Excalidraw drawings inline in Claude Code conversations",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-637",
      "rank": 643,
      "size": "XS",
      "importance": "medium",
      "score": 33,
      "condition": "ok",
      "dependsOn": [],
      "why": "Direct issue kickoff (skip planning) from dashboard UI",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-613",
      "rank": 645,
      "size": "M",
      "importance": "medium",
      "score": 33,
      "condition": "needs-refinement",
      "dependsOn": [],
      "why": "Investigate thinking effort levels for agents",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-531",
      "rank": 651,
      "size": "XS",
      "importance": "medium",
      "score": 32,
      "condition": "ok",
      "dependsOn": [],
      "why": "PAN: Windows Electron support (WSL2 required)",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-452",
      "rank": 652,
      "size": "M",
      "importance": "medium",
      "score": 32,
      "condition": "ok",
      "dependsOn": [],
      "why": "Conversation input bar",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-450",
      "rank": 653,
      "size": "M",
      "importance": "medium",
      "score": 32,
      "condition": "ok",
      "dependsOn": [],
      "why": "Adopt remaining Effect patterns",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-5154",
      "rank": 655,
      "size": "L",
      "importance": "low",
      "score": 30,
      "condition": "needs-refinement",
      "dependsOn": [],
      "why": "GitHub account, token and host per owner (work accounts, GHES). Not scheduled; needs a PRD first.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1066",
      "rank": 656,
      "size": "M",
      "importance": "medium",
      "score": 30,
      "condition": "ok",
      "dependsOn": [],
      "why": "Complete PAN-1048 R5: retire dispatchParallelReview body and specialists.ts module",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2936",
      "rank": 660,
      "size": "M",
      "importance": "low",
      "score": 29,
      "condition": "ok",
      "dependsOn": [],
      "why": "Handle loop.max_steps_exceeded: detect and nudge agents to continue instead of stranding them",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4373",
      "rank": 661,
      "size": "M",
      "importance": "medium",
      "score": 40,
      "condition": "ok",
      "dependsOn": [],
      "why": "Optional Jev relevance filter for prompt-time memory injection candidates; both prerequisites have closed",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2868",
      "rank": 662,
      "size": "M",
      "importance": "low",
      "score": 28,
      "condition": "ok",
      "dependsOn": [],
      "why": "Desktop window opens at fixed 1400×900",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2767",
      "rank": 663,
      "size": "M",
      "importance": "low",
      "score": 28,
      "condition": "ok",
      "dependsOn": [],
      "why": "Expose Codex app-server conversation controls in the dashboard",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-2679",
      "rank": 664,
      "size": "M",
      "importance": "low",
      "score": 28,
      "condition": "ok",
      "dependsOn": [],
      "why": "conv-lookup skill: resolve transcripts for codex and pi harness conversations",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2662",
      "rank": 665,
      "size": "M",
      "importance": "low",
      "score": 28,
      "condition": "ok",
      "dependsOn": [],
      "why": "Add project context-menu actions scoped to issues currently in the pipeline",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2645",
      "rank": 666,
      "size": "M",
      "importance": "low",
      "score": 28,
      "condition": "ok",
      "dependsOn": [],
      "why": "Add opt-in Observation-first conversation view",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-2635",
      "rank": 667,
      "size": "XS",
      "importance": "low",
      "score": 28,
      "condition": "ok",
      "dependsOn": [],
      "why": "pay down the 152-error src/dashboard/server typecheck debt",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-5066",
      "rank": 668,
      "size": "M",
      "importance": "medium",
      "score": 52,
      "condition": "ok",
      "dependsOn": [],
      "why": "Project skills in .pan/skills skip the CLI workspace fallback, never refresh, lose to bundled skills, and never reach Codex/Pi.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4350",
      "rank": 670,
      "size": "M",
      "importance": "medium",
      "score": 40,
      "condition": "needs-refinement",
      "dependsOn": [],
      "why": "Re-dispatch budget for foreman items; issue itself flags an unresolved conflict with the no-stored-state rule",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4003",
      "rank": 671,
      "size": "L",
      "importance": "medium",
      "score": 30,
      "condition": "ok",
      "dependsOn": [],
      "why": "Parked: delete the ohmypi/omp harness, keep Pi; obsoletes 10 open ohmypi issues and shrinks PAN-3958's CH-7 scope",
      "rationale": "New this run (opened 2026-09-23). Operator has already decided OMP is going away, so the 10 open ohmypi: issues are dead weight until this lands; ranked just under PAN-3958 because both are parked on the same scheduling call, and the deletion is smaller and fully decided.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4368",
      "rank": 672,
      "size": "S",
      "importance": "medium",
      "score": 40,
      "condition": "ok",
      "dependsOn": [],
      "why": "Operator-run checklist: verify Sonnet 5.5 across switch-model, fork and compaction (model-locked thinking blocks)",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2622",
      "rank": 673,
      "size": "M",
      "importance": "low",
      "score": 27,
      "condition": "ok",
      "dependsOn": [],
      "why": "cloister.toml materializes ALL defaults into the user file",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2600",
      "rank": 674,
      "size": "XS",
      "importance": "low",
      "score": 27,
      "condition": "ok",
      "dependsOn": [],
      "why": "Retire the Codex TUI path after app-server burn-in (no-loss audit gate)",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2533",
      "rank": 675,
      "size": "XS",
      "importance": "low",
      "score": 27,
      "condition": "ok",
      "dependsOn": [],
      "why": "UAT workspace magic-link login 502: Traefik picks unreachable panopticon IP for multi-homed fe/api",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2514",
      "rank": 677,
      "size": "M",
      "importance": "low",
      "score": 27,
      "condition": "ok",
      "dependsOn": [],
      "why": "Claude Code Traffic Inspector",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-2449",
      "rank": 680,
      "size": "M",
      "importance": "low",
      "score": 26,
      "condition": "ok",
      "dependsOn": [],
      "why": "start-planning: GITHUB_REPOS env shadows projects.yaml github_repo; unknown IDs fall through to Linear and plan the wrong issue",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3940",
      "rank": 682,
      "size": "XL",
      "importance": "low",
      "score": 30,
      "condition": "ok",
      "dependsOn": [],
      "why": "Parked epic: event-driven plugin/hook system on pipeline-notifier + hygiene-scheduler; do not pick up until the journal has soaked",
      "rationale": "Epic container, parked by design until the post-cut event chain has soaked; never picked up directly. No child issues filed yet, so no contains edges.",
      "gate": "auto",
      "planning": "auto",
      "isEpic": true
    },
    {
      "issue": "PAN-5608",
      "rank": 682,
      "size": "S",
      "importance": "low",
      "score": 35,
      "condition": "ok",
      "dependsOn": [],
      "why": "Orders routes resolve .pan from raw project.path, CLI via issue_routing; latent split for routed projects. Never fired yet.",
      "rationale": "Rank unchanged: its prerequisite PAN-5598 merged 2026-11-23, so the dependency is cleared; still a latent split that no registered project triggers.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2406",
      "rank": 684,
      "size": "S",
      "importance": "low",
      "score": 26,
      "condition": "ok",
      "dependsOn": [],
      "why": "Remaining scope: findAllWorkspacePaths must also enumerate -strike-wt and named-suffix worktrees; gaps 1 and 3 are moot.",
      "rationale": "Rank held at 657; triage narrowed the scope to one enumeration gap, so condition moves to ok and size to S.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4823",
      "rank": 686,
      "size": "XL",
      "importance": "medium",
      "score": 32,
      "condition": "ok",
      "dependsOn": [],
      "why": "Epic: Capacitor phone client for Anywhere without Tailscale; 15 children filed (#4828-4843); OD-1 settled; PAN-4774 done.",
      "rationale": "PAN-4774 (Anywhere release AC run) closed as completed, so that dependency is removed; rank held because the phone-app epic is feature work that still ranks below substrate items.",
      "gate": "auto",
      "planning": "auto",
      "isEpic": true
    },
    {
      "issue": "PAN-2353",
      "rank": 687,
      "size": "M",
      "importance": "low",
      "score": 26,
      "condition": "needs-refinement",
      "dependsOn": [],
      "why": "Overdeck Anywhere P1b: Hermes external-agent bridge (scoped API + Fly 6PN)",
      "rationale": "Rank 663->661 (slot swap within the Anywhere set) to follow PAN-2350's 2026-09-28 recommended order; no other node moved.",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-5518",
      "rank": 688,
      "size": "S",
      "importance": "medium",
      "score": 50,
      "condition": "needs-refinement",
      "dependsOn": [],
      "why": "roles.<role>.harness validates but no pipeline spawn reads it; CLI help says it is a default. Needs honor-or-retire decision first.",
      "rationale": "New: misleading config and help text, but the body leaves open whether to honor or retire the key, so it is needs-refinement and ranked with decision-first work.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3133",
      "rank": 689,
      "size": "S",
      "importance": "low",
      "score": 26,
      "condition": "ok",
      "dependsOn": [],
      "why": "Evaluation spike for TRON encoding of prompt-bound xBRIEF payloads; savings are modest today since agents get a bounded slice.",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-5082",
      "rank": 690,
      "size": "XL",
      "importance": "medium",
      "score": 50,
      "condition": "ok",
      "dependsOn": [],
      "why": "Move every MCP surface to SDK v2 for the 2026-07-28 spec while keeping 2025-11-25 clients; time it on PAN-5083 data.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2282",
      "rank": 692,
      "size": "M",
      "importance": "low",
      "score": 25,
      "condition": "ok",
      "dependsOn": [],
      "why": "Conversation view shows no history for ohmypi-harness conversations",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2091",
      "rank": 693,
      "size": "XS",
      "importance": "low",
      "score": 25,
      "condition": "ok",
      "dependsOn": [],
      "why": "delete dead IssueCockpitBody cockpit subtree (8 files, superseded by IssueMissionControl)",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2085",
      "rank": 694,
      "size": "M",
      "importance": "low",
      "score": 25,
      "condition": "ok",
      "dependsOn": [],
      "why": "Auto-isolate conversations in a lightweight git worktree (Conductor-style workspaces)",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2083",
      "rank": 696,
      "size": "M",
      "importance": "low",
      "score": 25,
      "condition": "ok",
      "dependsOn": [
        "PAN-1592"
      ],
      "why": "Composer: a failed first send leaves the text in BOTH the composer box and the retry outbox",
      "rationale": "Re-derived github-ref dependency this pass: the body names #1592 as the outbox reload-durability prerequisite. Rank unchanged - the cross-reference is not new.",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-2074",
      "rank": 698,
      "size": "XS",
      "importance": "low",
      "score": 25,
      "condition": "ok",
      "dependsOn": [],
      "why": "research: evaluate ponytail (DietrichGebert/ponytail) for prompt compression and consider building in-house",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-2006",
      "rank": 700,
      "size": "M",
      "importance": "low",
      "score": 25,
      "condition": "ok",
      "dependsOn": [],
      "why": "Pipeline semantics lock-down: Definition of Ready, pickup gates (parked/vetoed/blocks-main), unblock override, and Run definition",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-5487",
      "rank": 700,
      "size": "XS",
      "importance": "low",
      "score": 28,
      "condition": "ok",
      "dependsOn": [],
      "why": "pan scope --help says it moves xBRIEF files; the code rewrites status fields in place. Reword 5 descriptions.",
      "rationale": "New help-text cleanup; low impact, so it bands with low work.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5550",
      "rank": 701,
      "size": "XS",
      "importance": "low",
      "score": 34,
      "condition": "ok",
      "dependsOn": [],
      "why": "pan reload --force is a no-op and help plus core-commands.mdx still claim a deploy-window bypass; remove or define it.",
      "rationale": "New: dead flag and stale help text left from the deploy-window removal; cosmetic, ranked with other low help-text fixes.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2005",
      "rank": 702,
      "size": "M",
      "importance": "low",
      "score": 24,
      "condition": "ok",
      "dependsOn": [],
      "why": "Backlog Sequencer: Pickup Forecast",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-2002",
      "rank": 703,
      "size": "XS",
      "importance": "low",
      "score": 24,
      "condition": "ok",
      "dependsOn": [],
      "why": "[HUMAN-ONLY] Sign & notarize the macOS desktop build (Apple Developer ID)",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1999",
      "rank": 704,
      "size": "M",
      "importance": "low",
      "score": 24,
      "condition": "ok",
      "dependsOn": [],
      "why": "Backlog Sequencer: one sequencer per project (currently a single global runner scoped to PAN)",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1958",
      "rank": 708,
      "size": "M",
      "importance": "low",
      "score": 24,
      "condition": "ok",
      "dependsOn": [],
      "why": "Source-tagged programmatic delivery into pi conversation agents (extension sendUserMessage + input.source)",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1907",
      "rank": 709,
      "size": "M",
      "importance": "low",
      "score": 23,
      "condition": "ok",
      "dependsOn": [],
      "why": "Generalize ToS gate: block ALL non-Claude-Code harnesses from Anthropic-subscription models; gray out + non-selectable + validate every…",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-1782",
      "rank": 712,
      "size": "M",
      "importance": "low",
      "score": 23,
      "condition": "ok",
      "dependsOn": [],
      "why": "Handoff forks stall at \"Injecting…\" then die on double 300s summary timeout",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1646",
      "rank": 714,
      "size": "M",
      "importance": "low",
      "score": 23,
      "condition": "ok",
      "dependsOn": [],
      "why": "Rabbit-hole drift detection and lift-to-new-conversation",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1643",
      "rank": 715,
      "size": "M",
      "importance": "low",
      "score": 22,
      "condition": "ok",
      "dependsOn": [],
      "why": "Extend local Ollama support to Codex + Claude Code harnesses and dashboard model picker",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1592",
      "rank": 716,
      "size": "M",
      "importance": "low",
      "score": 22,
      "condition": "ok",
      "dependsOn": [],
      "why": "Composer: make ephemeral composer state reload-durable (pasted images + unsent/failed message text)",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1581",
      "rank": 717,
      "size": "M",
      "importance": "low",
      "score": 22,
      "condition": "ok",
      "dependsOn": [],
      "why": "Duplicate skills in picker: code-review collides with official plugin; beads/pan-flywheel/pan-handoff doubled across project+user sync",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1533",
      "rank": 718,
      "size": "M",
      "importance": "low",
      "score": 22,
      "condition": "ok",
      "dependsOn": [],
      "why": "Fork-into-worktree from conversation branch chip",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-1483",
      "rank": 719,
      "size": "XS",
      "importance": "low",
      "score": 22,
      "condition": "ok",
      "dependsOn": [],
      "why": "Distinguish general-use skills from Panopticon-only dev skills in pan sync",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1482",
      "rank": 720,
      "size": "M",
      "importance": "low",
      "score": 22,
      "condition": "ok",
      "dependsOn": [],
      "why": "Token spend report should aggregate data from repo, not just local machine",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1481",
      "rank": 721,
      "size": "M",
      "importance": "low",
      "score": 22,
      "condition": "ok",
      "dependsOn": [],
      "why": "Add cost-event telemetry for Caveman token savings",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1356",
      "rank": 722,
      "size": "M",
      "importance": "low",
      "score": 21,
      "condition": "ok",
      "dependsOn": [],
      "why": "Extend the memory Observation pipeline to ad-hoc conversations",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1242",
      "rank": 723,
      "size": "M",
      "importance": "low",
      "score": 21,
      "condition": "ok",
      "dependsOn": [],
      "why": "Create a new issue directly from a kanban column",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-1222",
      "rank": 724,
      "size": "M",
      "importance": "low",
      "score": 21,
      "condition": "ok",
      "dependsOn": [],
      "why": "Project-templated DB lifecycle: auxiliary databases + seed refresh from prod",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1208",
      "rank": 725,
      "size": "M",
      "importance": "low",
      "score": 21,
      "condition": "ok",
      "dependsOn": [],
      "why": "Polyrepo: support non-feature 'main' workspaces alongside feature-*",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4298",
      "rank": 728,
      "size": "XL",
      "importance": "low",
      "score": 20,
      "condition": "needs-refinement",
      "dependsOn": [],
      "why": "Anywhere paid tier: run agents on hosted Fly capacity; tenant isolation, credentials, metering open; PAN-1676 unbuilt",
      "rationale": "Billing PAN-4294 merged and closed 2026-11-16 and is dropped from dependsOn; PAN-1676 and the open design questions remain, so rank held.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1152",
      "rank": 729,
      "size": "XS",
      "importance": "low",
      "score": 21,
      "condition": "ok",
      "dependsOn": [],
      "why": "Remove PANOPTICON_DEV env-var persistence",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1123",
      "rank": 732,
      "size": "XS",
      "importance": "low",
      "score": 20,
      "condition": "ok",
      "dependsOn": [],
      "why": "Channels delivery: surface failures, add fallback toggle, route conversations through channels",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1121",
      "rank": 733,
      "size": "M",
      "importance": "low",
      "score": 20,
      "condition": "ok",
      "dependsOn": [],
      "why": "Context bloat: agents receive oversized prompts that exceed tool limits and force immediate compaction",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4248",
      "rank": 734,
      "size": "L",
      "importance": "medium",
      "score": 24,
      "condition": "ok",
      "dependsOn": [],
      "why": "List, pull and delete local Ollama models (size, store, in-use) in CLI, dashboard and doctor; PAN-1641 sidecar has merged.",
      "rationale": "Its only blocker, the PAN-1641 Ollama sidecar, closed as completed, so it moves into the freed rank 711 slot ahead of other local-model work.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1117",
      "rank": 735,
      "size": "M",
      "importance": "low",
      "score": 20,
      "condition": "ok",
      "dependsOn": [],
      "why": "Memory: pinned docs (long-form doc chunking + retrieval)",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1116",
      "rank": 736,
      "size": "M",
      "importance": "low",
      "score": 20,
      "condition": "ok",
      "dependsOn": [],
      "why": "Memory: cross-project search mode",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1065",
      "rank": 737,
      "size": "M",
      "importance": "low",
      "score": 20,
      "condition": "ok",
      "dependsOn": [],
      "why": "Validate issueId at every shell-string interpolation site (defense in depth)",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3971",
      "rank": 740,
      "size": "L",
      "importance": "low",
      "score": 20,
      "condition": "ok",
      "dependsOn": [],
      "why": "Overdeck-native artifact pages (pan artifact publish + state door + dashboard listing); body says backlog only, Claude artifacts work today",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6563",
      "rank": 740,
      "size": "M",
      "importance": "low",
      "score": 22,
      "condition": "ok",
      "dependsOn": [],
      "why": "Basalt (Blackwell local inference) as a provider beside Ollama; live check needs Blackwell hardware the host lacks.",
      "rationale": "New issue, filed only. It is a well-specified provider addition modeled on the Ollama path, but it is speculative and cannot be verified live on the RTX 3090 host, so it ranks with the other low-importance local-model issues (PAN-1643, PAN-4248, PAN-4275).",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3823",
      "rank": 745,
      "size": "XS",
      "importance": "low",
      "score": 20,
      "condition": "needs-refinement",
      "dependsOn": [],
      "why": "Image-only report titled \"pan sync issue\"; needs the command, output text, and expected behavior",
      "rationale": "New this run: low/20 — Image-only report titled \"pan sync issue\"; needs the command, output text, and expected behavior.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1049",
      "rank": 746,
      "size": "M",
      "importance": "low",
      "score": 19,
      "condition": "needs-refinement",
      "dependsOn": [],
      "why": "Spike: evaluate Tauri v2 desktop shell",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-984",
      "rank": 747,
      "size": "XS",
      "importance": "low",
      "score": 19,
      "condition": "needs-refinement",
      "dependsOn": [],
      "why": "Evaluate context-mode MCP server as session continuity + search layer",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-5431",
      "rank": 748,
      "size": "XS",
      "importance": "low",
      "score": 36,
      "condition": "ok",
      "dependsOn": [],
      "why": "CodeRabbit minor follow-up on PR #5429 (PAN-5424): RELEASING.md direct vs transitive deps wording; native path in a test assertion.",
      "rationale": "New CodeRabbit follow-up with two Minor findings (one doc wording, one test path); placed in a free low-tier slot beside comparable minor follow-ups.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5629",
      "rank": 748,
      "size": "XS",
      "importance": "low",
      "score": 36,
      "condition": "ok",
      "dependsOn": [],
      "why": "3 Minor CodeRabbit findings on merged PAN-5599 PR #5627: order-book docs wording and a post-backfill detail snapshot.",
      "rationale": "New advisory CodeRabbit follow-up with three Minor findings (two docs, one route snapshot); placed beside comparable minor follow-ups.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6188",
      "rank": 748,
      "size": "XS",
      "importance": "low",
      "score": 34,
      "condition": "ok",
      "dependsOn": [],
      "why": "1 Minor CodeRabbit doc finding on merged PAN-6182 PR #6186: asset-recovery note says blob: failures never reload; fix wording.",
      "rationale": "New issue: a one-line docs correction left over from the merged PAN-6182 CSP flake fix, so it ranks with the other low docs-only CodeRabbit follow-ups.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6408",
      "rank": 748,
      "size": "XS",
      "importance": "low",
      "score": 34,
      "condition": "ok",
      "dependsOn": [],
      "why": "1 Minor CodeRabbit finding on merged PAN-6385 PR #6406: ConversationHeader query key needs one failure contract; fix or close.",
      "rationale": "New auto-filed follow-up with a single Minor finding; placed with the other one-finding minor CodeRabbit follow-ups at rank 748.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-962",
      "rank": 749,
      "size": "M",
      "importance": "low",
      "score": 19,
      "condition": "needs-refinement",
      "dependsOn": [],
      "why": "Post-PAN-946: vBRIEF lifecycle follow-up plan",
      "rationale": "Triage: xBRIEF already ships file-based specs/continues under .pan/; verify remaining checklist items against the write-xbrief skill. Rank held.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5365",
      "rank": 751,
      "size": "S",
      "importance": "low",
      "score": 40,
      "condition": "needs-refinement",
      "dependsOn": [],
      "why": "MCP memory_add gains a source param now that PAN-5360 shipped; the supersedes-on-agent-surface decision is still open.",
      "rationale": "Its dependency PAN-5360 merged, so it is unblocked, but the supersedes policy is still an open decision, so it stays needs-refinement at the same rank.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-908",
      "rank": 753,
      "size": "M",
      "importance": "low",
      "score": 19,
      "condition": "ok",
      "dependsOn": [],
      "why": "PAN-908: Make work-agent spawn limits configurable and overridable",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-898",
      "rank": 754,
      "size": "M",
      "importance": "low",
      "score": 19,
      "condition": "ok",
      "dependsOn": [],
      "why": "Dashboard polling and WebSocket efficiency: remaining audit findings",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-853",
      "rank": 755,
      "size": "L",
      "importance": "low",
      "score": 19,
      "condition": "needs-refinement",
      "dependsOn": [],
      "why": "Evaluate terminal-bench@2.0 custom agent harnesses for Panopticon integration",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-4347",
      "rank": 758,
      "size": "S",
      "importance": "low",
      "score": 30,
      "condition": "ok",
      "dependsOn": [],
      "why": "pan done appends continue.json decisions to the PR body so significant decisions outlive the workspace",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-797",
      "rank": 759,
      "size": "M",
      "importance": "low",
      "score": 18,
      "condition": "needs-refinement",
      "dependsOn": [],
      "why": "Cost display: cache write tokens not shown separately; investigate Claude Code discrepancy",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-4275",
      "rank": 760,
      "size": "S",
      "importance": "low",
      "score": 20,
      "condition": "ok",
      "dependsOn": [],
      "why": "Prove a local Ollama model can finish a real work-agent task; gemma4:12b made zero tool calls. PAN-1641 has merged.",
      "rationale": "PAN-1641 closed as completed, which removes the merge blocker; rank unchanged because the open question is model capability, not the sidecar.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6568",
      "rank": 760,
      "size": "S",
      "importance": "low",
      "score": 30,
      "condition": "ok",
      "dependsOn": [],
      "why": "okf viewer \"Referenced from\" list from references/inbound.yaml; blocked until eltmon/okf#14 defines the file format.",
      "rationale": "Parent PAN-6566 merged and closed, so it leaves dependsOn; rank unchanged because eltmon/okf#14 must still define the inbound.yaml format.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2836",
      "rank": 761,
      "size": "M",
      "importance": "low",
      "score": 24,
      "condition": "needs-refinement",
      "dependsOn": [],
      "why": "Placement presets now belong on eltmon/okf#4 after the OKF v0.2 redesign; migrate verb collides; re-scope or move upstream",
      "rationale": "Moved down from 331 because the OKF v0.2 redesign moved init into eltmon/okf, so this overdeck issue needs re-scoping against eltmon/okf#4 before it is workable here.",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-790",
      "rank": 762,
      "size": "L",
      "importance": "low",
      "score": 18,
      "condition": "ok",
      "dependsOn": [],
      "why": "PAN-789: Eliminate remaining TanStack Query polling",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-786",
      "rank": 763,
      "size": "M",
      "importance": "low",
      "score": 18,
      "condition": "ok",
      "dependsOn": [],
      "why": "Post planning Q\\&A answers as issue comment",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-773",
      "rank": 768,
      "size": "XS",
      "importance": "low",
      "score": 17,
      "condition": "ok",
      "dependsOn": [],
      "why": "Design prompt-style overlays with model hierarchy and scoped toggles",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-772",
      "rank": 769,
      "size": "M",
      "importance": "low",
      "score": 17,
      "condition": "stale",
      "dependsOn": [],
      "why": "Auto-resume ladder paths it names are gone; terminal-stack consistency now means the Herdr/tmux contract in TERMINAL-BACKENDS.md",
      "rationale": "Triage: the respawn/recovery paths named are gone; stale at the tail.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-769",
      "rank": 771,
      "size": "M",
      "importance": "low",
      "score": 17,
      "condition": "stale",
      "dependsOn": [
        "PAN-750"
      ],
      "why": "Phase-transition history no longer accumulates in a record; a churn metric would be rebuilt from PR review cycles or the pipeline journal",
      "rationale": "Triage: the stored history is gone; stale at the tail.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-765",
      "rank": 772,
      "size": "M",
      "importance": "low",
      "score": 17,
      "condition": "ok",
      "dependsOn": [],
      "why": "Preserve trailing zeros in cost displays",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-4425",
      "rank": 774,
      "size": "M",
      "importance": "low",
      "score": 26,
      "condition": "ok",
      "dependsOn": [],
      "why": "Deft fork work in eltmon/directive (env off switch, external-orchestrator mode); outside the overdeck pipeline",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-750",
      "rank": 777,
      "size": "L",
      "importance": "low",
      "score": 16,
      "condition": "ok",
      "dependsOn": [],
      "why": "Complete Metrics Page Redesign",
      "rationale": "Its dependency PAN-751 closed, so the dependency is removed; rank is unchanged because nothing else about the issue changed.",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-735",
      "rank": 782,
      "size": "M",
      "importance": "low",
      "score": 16,
      "condition": "ok",
      "dependsOn": [],
      "why": "Settings page: review and configure overridden subagent model files",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-730",
      "rank": 783,
      "size": "M",
      "importance": "low",
      "score": 16,
      "condition": "ok",
      "dependsOn": [],
      "why": "Add provider account telemetry for credits, balances, and usage",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-701",
      "rank": 784,
      "size": "XS",
      "importance": "low",
      "score": 15,
      "condition": "ok",
      "dependsOn": [],
      "why": "Quick-Create conversation via keystroke using Conversations-page default model",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-663",
      "rank": 785,
      "size": "XS",
      "importance": "low",
      "score": 15,
      "condition": "ok",
      "dependsOn": [],
      "why": "Workspace frontend containers not auto-started for panopticon-cli self-hosted workspaces",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-622",
      "rank": 787,
      "size": "M",
      "importance": "low",
      "score": 15,
      "condition": "ok",
      "dependsOn": [],
      "why": "YAML workflow DAGs: custom per-project pipeline definitions",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-623",
      "rank": 788,
      "size": "M",
      "importance": "low",
      "score": 15,
      "condition": "ok",
      "dependsOn": [],
      "why": "Multi-channel workflow triggers: Slack, Discord, Telegram, GitHub webhooks",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-591",
      "rank": 792,
      "size": "XS",
      "importance": "low",
      "score": 14,
      "condition": "ok",
      "dependsOn": [],
      "why": "Integrate Karpathy LLM guidelines into all Panopticon CLAUDE.md templates",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-568",
      "rank": 796,
      "size": "M",
      "importance": "low",
      "score": 14,
      "condition": "ok",
      "dependsOn": [],
      "why": "Kanban: Show workspace and tmux session counts in stats",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-564",
      "rank": 798,
      "size": "M",
      "importance": "low",
      "score": 14,
      "condition": "needs-refinement",
      "dependsOn": [],
      "why": "Reopened: cleanup called it fixed on main (menu opens upward, capped), but the verifier was unsure; confirm before work.",
      "rationale": "Reopened by the backlog cleanup after its verifier downgraded a fixed-on-main verdict, so the condition moves to needs-refinement until someone confirms the menu still misplaces; rank unchanged.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-461",
      "rank": 805,
      "size": "M",
      "importance": "low",
      "score": 13,
      "condition": "ok",
      "dependsOn": [],
      "why": "Deep-wipe multi-step progress dialog",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2346",
      "rank": 809,
      "size": "XS",
      "importance": "low",
      "score": 10,
      "condition": "ok",
      "dependsOn": [],
      "why": "docs: refresh AGENT_TYPES_INDEX.md to the post-Cut taxonomy in ROLES.md (xBRIEF items, foreman, conv-flywheel, worker role).",
      "rationale": "Rank held; triage gave a concrete refresh target, so condition moves to ok.",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-2345",
      "rank": 810,
      "size": "XS",
      "importance": "low",
      "score": 10,
      "condition": "ok",
      "dependsOn": [],
      "why": "docs: rewrite pan-done.md against done.ts + done-preflight.ts; fix continue path; point MERGE link at MERGE-WORKFLOW.md.",
      "rationale": "Rank held; triage gave concrete source files and link targets, so condition moves to ok.",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-2344",
      "rank": 811,
      "size": "XS",
      "importance": "low",
      "score": 10,
      "condition": "needs-refinement",
      "dependsOn": [],
      "why": "docs: rewrite KANBAN-MODEL.md for the current pipeline; relabeled needs-rescope, so scope must be restated before work.",
      "rationale": "Rank held; the issue was relabeled needs-rescope, so condition moves to needs-refinement until the rewrite scope is restated.",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-2343",
      "rank": 812,
      "size": "XS",
      "importance": "low",
      "score": 10,
      "condition": "ok",
      "dependsOn": [],
      "why": "docs: rewrite MISSION-CONTROL.md: state label from deriveStateLabel, membership, liveness.ts; review_status table is gone.",
      "rationale": "Rank held; triage named the current label sources the rewrite must describe.",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-2071",
      "rank": 814,
      "size": "XS",
      "importance": "low",
      "score": 9,
      "condition": "ok",
      "dependsOn": [],
      "why": "docs: add user-facing page for the Hooks system",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-2068",
      "rank": 815,
      "size": "XS",
      "importance": "low",
      "score": 9,
      "condition": "ok",
      "dependsOn": [],
      "why": "docs: add user-facing page for Caveman (agent output compression)",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-2067",
      "rank": 816,
      "size": "XS",
      "importance": "low",
      "score": 9,
      "condition": "ok",
      "dependsOn": [],
      "why": "docs: add user-facing page for RTK (Bash output compression)",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-1684",
      "rank": 817,
      "size": "XS",
      "importance": "low",
      "score": 9,
      "condition": "ok",
      "dependsOn": [],
      "why": "build full marketing kit + plan (SEO, video list, channels) from MARKETING.md seed",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1683",
      "rank": 818,
      "size": "XS",
      "importance": "low",
      "score": 9,
      "condition": "ok",
      "dependsOn": [],
      "why": "docs: canonical agent session-prefix registry + reconcile role taxonomy (ROLES.md/AGENT_TYPES_INDEX/CLAUDE.md)",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-1474",
      "rank": 819,
      "size": "M",
      "importance": "low",
      "score": 9,
      "condition": "ok",
      "dependsOn": [],
      "why": "Add ACKNOWLEDGEMENTS doc",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1469",
      "rank": 820,
      "size": "M",
      "importance": "low",
      "score": 9,
      "condition": "ok",
      "dependsOn": [],
      "why": "End-to-end review and consolidation of all project documentation",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-674",
      "rank": 821,
      "size": "XS",
      "importance": "low",
      "score": 9,
      "condition": "ok",
      "dependsOn": [],
      "why": "docs: add glossary of Panopticon domain terms",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-106",
      "rank": 824,
      "size": "M",
      "importance": "high",
      "score": 77,
      "condition": "stale",
      "dependsOn": [],
      "why": "Cost prediction/estimation for in-progress work",
      "rationale": "Cost prediction/estimation for in-progress work — folds burn-rate estimation into the breaker.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-262",
      "rank": 825,
      "size": "M",
      "importance": "high",
      "score": 65,
      "condition": "stale",
      "dependsOn": [],
      "why": "Refactor post-merge lifecycle into composable, idempotent operations",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-176",
      "rank": 826,
      "size": "M",
      "importance": "high",
      "score": 65,
      "condition": "stale",
      "dependsOn": [],
      "why": "PAN-176: Hook-enforced delegation guardrails for specialist agents",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-304",
      "rank": 829,
      "size": "S",
      "importance": "medium",
      "score": 49,
      "condition": "stale",
      "dependsOn": [],
      "why": "closeLinearDirect returns stepOk even when state update never happens",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-244",
      "rank": 831,
      "size": "S",
      "importance": "medium",
      "score": 49,
      "condition": "needs-refinement",
      "dependsOn": [],
      "why": "Reopened: deep-wipe now removes worktree and branches; only a rare fallback path skips the prune. Narrow scope to that path.",
      "rationale": "Reopened by the backlog cleanup; the verifier found the normal deep-wipe path fixed and only a fallback skipping the prune, so the issue is no longer stale but needs its scope narrowed; rank unchanged.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4332",
      "rank": 832,
      "size": "M",
      "importance": "low",
      "score": 22,
      "condition": "ok",
      "dependsOn": [],
      "why": "Interop: continue t3code sessions in Overdeck and back via native transcripts; PAN-2609 Phase A has closed",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-113",
      "rank": 833,
      "size": "S",
      "importance": "medium",
      "score": 48,
      "condition": "stale",
      "dependsOn": [],
      "why": "Dashboard 'Start Agent' returns success before verifying agent actually started",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-49",
      "rank": 834,
      "size": "XS",
      "importance": "medium",
      "score": 48,
      "condition": "stale",
      "dependsOn": [],
      "why": "Fix CloisterService tests that require real runtime",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-294",
      "rank": 835,
      "size": "M",
      "importance": "medium",
      "score": 32,
      "condition": "stale",
      "dependsOn": [],
      "why": "Surface module initialization errors as system-level, not per-issue",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-277",
      "rank": 837,
      "size": "M",
      "importance": "medium",
      "score": 31,
      "condition": "stale",
      "dependsOn": [],
      "why": "Session reasoning capture & collaborative PRD refinement",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-255",
      "rank": 839,
      "size": "M",
      "importance": "medium",
      "score": 31,
      "condition": "stale",
      "dependsOn": [],
      "why": "Agents lack awareness of MCP tools",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-252",
      "rank": 840,
      "size": "XS",
      "importance": "medium",
      "score": 31,
      "condition": "stale",
      "dependsOn": [],
      "why": "Disable Sync with Main button when workspace is up to date",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-243",
      "rank": 841,
      "size": "M",
      "importance": "medium",
      "score": 31,
      "condition": "stale",
      "dependsOn": [],
      "why": "Audit dashboard actions: ensure all are available via CLI",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-54",
      "rank": 843,
      "size": "L",
      "importance": "medium",
      "score": 31,
      "condition": "stale",
      "dependsOn": [],
      "why": "e2e command for full workflow integration test",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-37",
      "rank": 845,
      "size": "M",
      "importance": "medium",
      "score": 30,
      "condition": "stale",
      "dependsOn": [],
      "why": "Support external PR selection for merge-agent",
      "rationale": "Rank 825->826: resolves a duplicate rank shared with a pinned in-workspace issue; impact assessment unchanged.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2775",
      "rank": 848,
      "size": "S",
      "importance": "low",
      "score": 20,
      "condition": "needs-refinement",
      "dependsOn": [],
      "why": "Stale: targets boot-correlated reaping (boot reconciliation) deleted by the PAN-3917 cut (ca15def); re-triage or close",
      "rationale": "Triage: heartbeat-dead handling and sweep/reap logic changed substantially; verify boot-correlated false reaps against liveness-reconcile / closed-issue-reap. Rank held.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5033",
      "rank": 849,
      "size": "XS",
      "importance": "medium",
      "score": 46,
      "condition": "ok",
      "dependsOn": [],
      "why": "OpenClaw Connect a bot snippet omits hooks.allowConversationAccess, so the needs-you summary stays off with no message.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3505",
      "rank": 850,
      "size": "XS",
      "importance": "low",
      "score": 20,
      "condition": "needs-refinement",
      "dependsOn": [],
      "why": "Stale: targets the flywheel state write door deleted by the PAN-3917 cut (ca15def); re-triage or close",
      "rationale": "Triage: flywheelRunId and the main-push guard both still exist; verify the allowlist bug against current logic. Rank held.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5043",
      "rank": 851,
      "size": "S",
      "importance": "medium",
      "score": 44,
      "condition": "ok",
      "dependsOn": [],
      "why": "Commit the phone-app iOS Simulator harness (Miniflare connect stand-in, stub account service, rig steps) built twice by hand.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5065",
      "rank": 852,
      "size": "L",
      "importance": "medium",
      "score": 44,
      "condition": "ok",
      "dependsOn": [],
      "why": "Opt-in mode where a project's agents and gates stop seeing ~/.overdeck.env keys the project did not list.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3321",
      "rank": 853,
      "size": "XS",
      "importance": "low",
      "score": 20,
      "condition": "stale",
      "dependsOn": [],
      "why": "Stale: targets pan unstick deleted by the PAN-3917 cut (ca15def); re-triage or close",
      "rationale": "Demoted from rank 490: the component this issue targets (pan unstick) was deleted by the PAN-3917 cut on main; the issue needs re-triage against the new tree or closure.",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-299",
      "rank": 856,
      "size": "M",
      "importance": "low",
      "score": 13,
      "condition": "stale",
      "dependsOn": [],
      "why": "Granular session state persistence across context compaction",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-298",
      "rank": 857,
      "size": "M",
      "importance": "low",
      "score": 13,
      "condition": "stale",
      "dependsOn": [],
      "why": "Auto-detect package manager and runtime in workspace setup",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-297",
      "rank": 858,
      "size": "M",
      "importance": "low",
      "score": 12,
      "condition": "stale",
      "dependsOn": [],
      "why": "Workspace templates: pre/post tool hooks for auto-format, typecheck, lint",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-271",
      "rank": 860,
      "size": "M",
      "importance": "low",
      "score": 12,
      "condition": "stale",
      "dependsOn": [],
      "why": "Auto-assign Linear project from project config when creating issues",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-228",
      "rank": 863,
      "size": "M",
      "importance": "low",
      "score": 12,
      "condition": "stale",
      "dependsOn": [],
      "why": "Shift-left post-edit diagnostics",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-227",
      "rank": 864,
      "size": "M",
      "importance": "low",
      "score": 12,
      "condition": "stale",
      "dependsOn": [],
      "why": "Phase gate validation",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-198",
      "rank": 865,
      "size": "M",
      "importance": "low",
      "score": 12,
      "condition": "stale",
      "dependsOn": [],
      "why": "Structured audit trail for agent actions",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-190",
      "rank": 866,
      "size": "M",
      "importance": "low",
      "score": 12,
      "condition": "stale",
      "dependsOn": [],
      "why": "PAN-190: Specialized reviewer prompts (industry best-practice checklists)",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-55",
      "rank": 872,
      "size": "M",
      "importance": "low",
      "score": 11,
      "condition": "stale",
      "dependsOn": [],
      "why": "Track specialist costs with time period filtering",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-44",
      "rank": 873,
      "size": "M",
      "importance": "low",
      "score": 10,
      "condition": "stale",
      "dependsOn": [],
      "why": "Planning should fetch ALL issue context: comments, attachments, linked issues, discussions",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5908",
      "rank": 881,
      "size": "XS",
      "importance": "low",
      "score": 15,
      "condition": "needs-refinement",
      "dependsOn": [],
      "why": "Auto-filed CodeRabbit follow-up for PR #5901; same finding as PAN-5909 item 1. Close as duplicate of PAN-5909.",
      "rationale": "New auto-filed CodeRabbit relay; its one finding is already covered by PAN-5909, so it ranks low as a likely duplicate.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2028",
      "rank": 883,
      "size": "M",
      "importance": "low",
      "score": 8,
      "condition": "needs-refinement",
      "dependsOn": [],
      "why": "Subsumed by PAN-4003 (OMP harness removal): per-provider cost grouping keyed on omp",
      "rationale": "PAN-4003 (opened 2026-09-23) names this issue as a close-as-won't-do or fold-in candidate under the standing operator decision to drop the Oh My Pi harness, so it must not be picked up on its old rank until PAN-4003 is scheduled and decides its fate. gate and planning preserved verbatim.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2025",
      "rank": 884,
      "size": "M",
      "importance": "low",
      "score": 15,
      "condition": "needs-refinement",
      "dependsOn": [],
      "why": "Operator decision drops Oh My Pi harness support (removal tracked in PAN-4003); close this ohmypi follow-up as won't-do.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5449",
      "rank": 888,
      "size": "M",
      "importance": "low",
      "score": 36,
      "condition": "ok",
      "dependsOn": [],
      "why": "Unblocked: PAN-4590 sast gate merged. A skipped sast scan renders as a green pass; add skipped state + findings list.",
      "rationale": "PAN-4590 merged on 2026-11-16, so this issue is now startable. The live gate shows a skipped scan as a pass, so it takes the freed rank 888, ahead of the pinned Semgrep children.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5434",
      "rank": 889,
      "size": "M",
      "importance": "low",
      "score": 32,
      "condition": "ok",
      "dependsOn": [],
      "why": "Codex apply_patch post-edit Semgrep scan; needs a hooks.json composer shared with SageOx. PAN-4591 merged; live Codex probe first.",
      "rationale": "PAN-4591 (Semgrep in-session) merged on 2026-11-16, so this deferred slice is unblocked and takes the parent's freed slot at 889.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5453",
      "rank": 890,
      "size": "M",
      "importance": "low",
      "score": 28,
      "condition": "ok",
      "dependsOn": [],
      "why": "One-time $3 Creem 'Extra 50 GB relay' product, per-account relayCapBytes and a live entitlement push to connect. Billing landed.",
      "rationale": "Billing PAN-4294 merged and closed 2026-11-16, so this is unblocked; value still waits on relay users hitting the allowance, so rank held.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5022",
      "rank": 893,
      "size": "L",
      "importance": "medium",
      "score": 42,
      "condition": "ok",
      "dependsOn": [],
      "why": "Phone app: relay notification preferences to offline machines via the directory, and drop muted pushes on the phone.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5029",
      "rank": 895,
      "size": "M",
      "importance": "medium",
      "score": 40,
      "condition": "needs-refinement",
      "dependsOn": [],
      "why": "Grok Build Tailscale reach can't work: pan mcp serve verifies tokens only against its own machine. Needs a design choice.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4842",
      "rank": 896,
      "size": "S",
      "importance": "medium",
      "score": 26,
      "condition": "ok",
      "dependsOn": [],
      "why": "Phone app W-DOC: phone-app.mdx and updates to Anywhere, push, tailscale and service docs; finished last.",
      "rationale": "PAN-4774 (Anywhere release AC run) closed as completed, so that dependency is removed; rank held because the phone-app epic is feature work that still ranks below substrate items.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4851",
      "rank": 897,
      "size": "S",
      "importance": "low",
      "score": 15,
      "condition": "needs-refinement",
      "dependsOn": [],
      "why": "Open question: opt-in Overdeck reviewer for Deft-pipeline issues; operator says low priority, do not plan or start without them",
      "rationale": "Rank kept at the bottom: PAN-4820 closed so the dependency is dropped, but the operator still parks this undecided low-priority question.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4887",
      "rank": 898,
      "size": "M",
      "importance": "medium",
      "score": 30,
      "condition": "ok",
      "dependsOn": [],
      "why": "Phone app: let phone credentials reach linked machines (fleet Needs-you, linked-conv proxy, /ws/linked); PAN-4835 merged.",
      "rationale": "PAN-4835 merged in #4894, which clears its only dependency; rank held because the Anywhere phone epic is low-impact relative to substrate work above it.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5207",
      "rank": 899,
      "size": "L",
      "importance": "low",
      "score": 15,
      "condition": "needs-refinement",
      "dependsOn": [
        "PAN-5202"
      ],
      "why": "Parked by the operator: Flux meeting bots for Zoom, Teams, Meet, Slack as a paid integration. Do not start.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5456",
      "rank": 900,
      "size": "M",
      "importance": "low",
      "score": 22,
      "condition": "needs-refinement",
      "dependsOn": [
        "PAN-4297"
      ],
      "why": "+100 GB hosted vault add-on; billing model (Creem per-unit vs variants) undecided; needs hosted vault PAN-4297 first.",
      "rationale": "Billing PAN-4294 merged and closed 2026-11-16 and is dropped from dependsOn; it still waits on PAN-4297 and an open billing choice, so rank held.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5444",
      "rank": 903,
      "size": "XS",
      "importance": "low",
      "score": 36,
      "condition": "ok",
      "dependsOn": [],
      "why": "Two Minor CodeRabbit findings left on merged PR #5443: semgrep repo rules resolve from event cwd; hook tests not isolated from Docker.",
      "rationale": "New this pass: advisory CodeRabbit follow-up to merged PAN-4591, ranked with the other minor-finding follow-ups.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5405",
      "rank": 904,
      "size": "S",
      "importance": "medium",
      "score": 46,
      "condition": "ok",
      "dependsOn": [],
      "why": "CodeRabbit follow-up on PR #5403: changes-query refetch after turns, Send menu keyboard/scheduling guard, tab-menu focus.",
      "rationale": "New CodeRabbit follow-up from the merged PAN-5295 PR; one Major and four Minor frontend findings, ranked with comparable follow-ups.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2423",
      "rank": 905,
      "size": "XS",
      "importance": "low",
      "score": 15,
      "condition": "stale",
      "dependsOn": [],
      "why": "Likely fixed: rebuild now uses the PAN-3049 resolver (docker.ts:181) and reap has no hardcoded prefix; confirm and close.",
      "rationale": "Demoted: a 2026-11-23 comment and a code check show both the rebuild and reap hardcodes are gone, so only an operator close remains.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5467",
      "rank": 908,
      "size": "XL",
      "importance": "low",
      "score": 20,
      "condition": "needs-refinement",
      "dependsOn": [],
      "why": "Docs epic: all 23 referenced child issues are closed and no open child remains; confirm the overhaul is done and close.",
      "gate": "auto",
      "planning": "auto",
      "isEpic": true
    },
    {
      "issue": "PAN-6455",
      "rank": 909,
      "size": "S",
      "importance": "low",
      "score": 10,
      "condition": "ok",
      "dependsOn": [],
      "why": "Fixed by PAN-6448's PR #6454, now merged to main; close this issue. Do not pick up as separate work.",
      "rationale": "Kept at rank 909 and dependency on PAN-6448 cleared: PR #6454 merged to main (b382fbe8f1a) with the fix and a covering test, so this issue only needs closing.",
      "gate": "auto",
      "planning": "auto"
    }
  ],
  "edges": [
    {
      "from": "PAN-1166",
      "to": "PAN-2351",
      "type": "unblocks",
      "source": "operator",
      "confidence": 1
    },
    {
      "from": "PAN-1592",
      "to": "PAN-2083",
      "type": "unblocks",
      "source": "github-ref",
      "confidence": 0.9
    },
    {
      "from": "PAN-1711",
      "to": "PAN-2905",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.7
    },
    {
      "from": "PAN-1711",
      "to": "PAN-3522",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.75
    },
    {
      "from": "PAN-1824",
      "to": "PAN-2421",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.8
    },
    {
      "from": "PAN-1824",
      "to": "PAN-4705",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.4
    },
    {
      "from": "PAN-1999",
      "to": "PAN-6397",
      "type": "informs",
      "source": "github-ref",
      "confidence": 0.5
    },
    {
      "from": "PAN-2079",
      "to": "PAN-2080",
      "type": "unblocks",
      "source": "github-ref",
      "confidence": 0.95
    },
    {
      "from": "PAN-2211",
      "to": "PAN-2210",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.6
    },
    {
      "from": "PAN-2337",
      "to": "PAN-2932",
      "type": "unblocks",
      "source": "ai-inferred",
      "confidence": 0.7
    },
    {
      "from": "PAN-2337",
      "to": "PAN-2957",
      "type": "unblocks",
      "source": "ai-inferred",
      "confidence": 0.7
    },
    {
      "from": "PAN-2350",
      "to": "PAN-2353",
      "type": "contains",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-2350",
      "to": "PAN-3862",
      "type": "contains",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-2350",
      "to": "PAN-4297",
      "type": "contains",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-2350",
      "to": "PAN-4298",
      "type": "contains",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-2350",
      "to": "PAN-4308",
      "type": "contains",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-2350",
      "to": "PAN-4332",
      "type": "contains",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-2350",
      "to": "PAN-4418",
      "type": "contains",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-2350",
      "to": "PAN-4419",
      "type": "contains",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-2350",
      "to": "PAN-4420",
      "type": "contains",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-2350",
      "to": "PAN-5453",
      "type": "contains",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-2416",
      "to": "PAN-6023",
      "type": "informs",
      "source": "github-ref",
      "confidence": 0.8
    },
    {
      "from": "PAN-2566",
      "to": "PAN-2565",
      "type": "contains",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-2566",
      "to": "PAN-277",
      "type": "informs",
      "source": "github-ref",
      "confidence": 0.9
    },
    {
      "from": "PAN-2626",
      "to": "PAN-4924",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.6
    },
    {
      "from": "PAN-2642",
      "to": "PAN-1042",
      "type": "contains",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-2642",
      "to": "PAN-106",
      "type": "contains",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-2642",
      "to": "PAN-1868",
      "type": "contains",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-2642",
      "to": "PAN-2079",
      "type": "contains",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-2642",
      "to": "PAN-2392",
      "type": "contains",
      "source": "github-ref",
      "confidence": 0.8
    },
    {
      "from": "PAN-2642",
      "to": "PAN-2443",
      "type": "contains",
      "source": "github-ref",
      "confidence": 0.8
    },
    {
      "from": "PAN-2642",
      "to": "PAN-570",
      "type": "contains",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-2642",
      "to": "PAN-570",
      "type": "unblocks",
      "source": "github-ref",
      "confidence": 0.95
    },
    {
      "from": "PAN-2642",
      "to": "PAN-797",
      "type": "contains",
      "source": "github-ref",
      "confidence": 0.8
    },
    {
      "from": "PAN-2775",
      "to": "PAN-2758",
      "type": "informs",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-2954",
      "to": "PAN-6082",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.5
    },
    {
      "from": "PAN-2976",
      "to": "PAN-2977",
      "type": "unblocks",
      "source": "github-ref",
      "confidence": 0.95
    },
    {
      "from": "PAN-2976",
      "to": "PAN-2978",
      "type": "unblocks",
      "source": "github-ref",
      "confidence": 0.95
    },
    {
      "from": "PAN-2977",
      "to": "PAN-2978",
      "type": "unblocks",
      "source": "github-ref",
      "confidence": 0.9
    },
    {
      "from": "PAN-3032",
      "to": "PAN-3174",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.85
    },
    {
      "from": "PAN-3040",
      "to": "PAN-3708",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.7
    },
    {
      "from": "PAN-3054",
      "to": "PAN-4364",
      "type": "informs",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-3054",
      "to": "PAN-4367",
      "type": "informs",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-3062",
      "to": "PAN-3505",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.8
    },
    {
      "from": "PAN-3107",
      "to": "PAN-3108",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.7
    },
    {
      "from": "PAN-3118",
      "to": "PAN-3043",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.8
    },
    {
      "from": "PAN-3129",
      "to": "PAN-3130",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.7
    },
    {
      "from": "PAN-3234",
      "to": "PAN-3235",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.7
    },
    {
      "from": "PAN-3234",
      "to": "PAN-6008",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.5
    },
    {
      "from": "PAN-3270",
      "to": "PAN-3325",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.7
    },
    {
      "from": "PAN-3325",
      "to": "PAN-3697",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.7
    },
    {
      "from": "PAN-3354",
      "to": "PAN-5571",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.4
    },
    {
      "from": "PAN-3460",
      "to": "PAN-3463",
      "type": "informs",
      "source": "github-ref",
      "confidence": 0.8
    },
    {
      "from": "PAN-3522",
      "to": "PAN-5987",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.7
    },
    {
      "from": "PAN-3524",
      "to": "PAN-1711",
      "type": "informs",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-3524",
      "to": "PAN-1824",
      "type": "informs",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-3557",
      "to": "PAN-2186",
      "type": "informs",
      "source": "github-ref",
      "confidence": 0.9
    },
    {
      "from": "PAN-3560",
      "to": "PAN-3563",
      "type": "informs",
      "source": "github-ref",
      "confidence": 0.85
    },
    {
      "from": "PAN-3560",
      "to": "PAN-6012",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.6
    },
    {
      "from": "PAN-3563",
      "to": "PAN-3560",
      "type": "informs",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-3566",
      "to": "PAN-2706",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.7
    },
    {
      "from": "PAN-3566",
      "to": "PAN-3274",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.8
    },
    {
      "from": "PAN-3566",
      "to": "PAN-3563",
      "type": "informs",
      "source": "github-ref",
      "confidence": 0.9
    },
    {
      "from": "PAN-3830",
      "to": "PAN-3831",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.6
    },
    {
      "from": "PAN-3946",
      "to": "PAN-3944",
      "type": "informs",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-4003",
      "to": "PAN-2028",
      "type": "informs",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-4003",
      "to": "PAN-2282",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.85
    },
    {
      "from": "PAN-4003",
      "to": "PAN-4555",
      "type": "informs",
      "source": "github-ref",
      "confidence": 0.5
    },
    {
      "from": "PAN-4203",
      "to": "PAN-4204",
      "type": "unblocks",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-4240",
      "to": "PAN-6083",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.4
    },
    {
      "from": "PAN-4241",
      "to": "PAN-4240",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.5
    },
    {
      "from": "PAN-4241",
      "to": "PAN-6083",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.5
    },
    {
      "from": "PAN-4275",
      "to": "PAN-6563",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.4
    },
    {
      "from": "PAN-4297",
      "to": "PAN-5456",
      "type": "unblocks",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-4345",
      "to": "PAN-4346",
      "type": "informs",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-4349",
      "to": "PAN-4302",
      "type": "informs",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-4360",
      "to": "PAN-4627",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.5
    },
    {
      "from": "PAN-4364",
      "to": "PAN-3667",
      "type": "informs",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-4367",
      "to": "PAN-1852",
      "type": "informs",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-4409",
      "to": "PAN-4410",
      "type": "unblocks",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-4418",
      "to": "PAN-4419",
      "type": "unblocks",
      "source": "github-ref",
      "confidence": 0.8
    },
    {
      "from": "PAN-4512",
      "to": "PAN-5517",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.5
    },
    {
      "from": "PAN-4544",
      "to": "PAN-5381",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.4
    },
    {
      "from": "PAN-4552",
      "to": "PAN-2416",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.5
    },
    {
      "from": "PAN-4552",
      "to": "PAN-2625",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.35
    },
    {
      "from": "PAN-4629",
      "to": "PAN-6025",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.5
    },
    {
      "from": "PAN-4675",
      "to": "PAN-3557",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.8
    },
    {
      "from": "PAN-4675",
      "to": "PAN-4547",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.5
    },
    {
      "from": "PAN-4705",
      "to": "PAN-6561",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.5
    },
    {
      "from": "PAN-4710",
      "to": "PAN-4554",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.6
    },
    {
      "from": "PAN-4747",
      "to": "PAN-3508",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.5
    },
    {
      "from": "PAN-4823",
      "to": "PAN-4842",
      "type": "contains",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-4823",
      "to": "PAN-4887",
      "type": "contains",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-4887",
      "to": "PAN-4842",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.6
    },
    {
      "from": "PAN-5048",
      "to": "PAN-5028",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.6
    },
    {
      "from": "PAN-5201",
      "to": "PAN-5202",
      "type": "unblocks",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-5202",
      "to": "PAN-5207",
      "type": "unblocks",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-5227",
      "to": "PAN-5264",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.5
    },
    {
      "from": "PAN-5263",
      "to": "PAN-5264",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.4
    },
    {
      "from": "PAN-5312",
      "to": "PAN-6455",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.4
    },
    {
      "from": "PAN-5435",
      "to": "PAN-5436",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.5
    },
    {
      "from": "PAN-5435",
      "to": "PAN-5437",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.5
    },
    {
      "from": "PAN-5435",
      "to": "PAN-5438",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.5
    },
    {
      "from": "PAN-5435",
      "to": "PAN-5439",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.5
    },
    {
      "from": "PAN-5435",
      "to": "PAN-5440",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.5
    },
    {
      "from": "PAN-5446",
      "to": "PAN-5449",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.6
    },
    {
      "from": "PAN-5446",
      "to": "PAN-6193",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.4
    },
    {
      "from": "PAN-5532",
      "to": "PAN-2344",
      "type": "informs",
      "source": "github-ref",
      "confidence": 0.6
    },
    {
      "from": "PAN-5537",
      "to": "PAN-3566",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.6
    },
    {
      "from": "PAN-5544",
      "to": "PAN-5548",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.7
    },
    {
      "from": "PAN-5560",
      "to": "PAN-5552",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.5
    },
    {
      "from": "PAN-5575",
      "to": "PAN-5578",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.5
    },
    {
      "from": "PAN-5632",
      "to": "PAN-6113",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.6
    },
    {
      "from": "PAN-5641",
      "to": "PAN-5863",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.4
    },
    {
      "from": "PAN-5792",
      "to": "PAN-5819",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.5
    },
    {
      "from": "PAN-5824",
      "to": "PAN-5792",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.6
    },
    {
      "from": "PAN-5848",
      "to": "PAN-5897",
      "type": "contains",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-5848",
      "to": "PAN-5903",
      "type": "contains",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-5848",
      "to": "PAN-5904",
      "type": "contains",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-5848",
      "to": "PAN-5905",
      "type": "contains",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-5848",
      "to": "PAN-5906",
      "type": "contains",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-5848",
      "to": "PAN-5907",
      "type": "contains",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-5848",
      "to": "PAN-5921",
      "type": "contains",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-5848",
      "to": "PAN-5922",
      "type": "contains",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-5897",
      "to": "PAN-5907",
      "type": "unblocks",
      "source": "github-ref",
      "confidence": 0.9
    },
    {
      "from": "PAN-5899",
      "to": "PAN-5868",
      "type": "informs",
      "source": "github-ref",
      "confidence": 0.6
    },
    {
      "from": "PAN-5903",
      "to": "PAN-5906",
      "type": "unblocks",
      "source": "github-ref",
      "confidence": 0.95
    },
    {
      "from": "PAN-5903",
      "to": "PAN-5907",
      "type": "unblocks",
      "source": "github-ref",
      "confidence": 0.95
    },
    {
      "from": "PAN-5904",
      "to": "PAN-5907",
      "type": "unblocks",
      "source": "github-ref",
      "confidence": 0.95
    },
    {
      "from": "PAN-5905",
      "to": "PAN-5906",
      "type": "unblocks",
      "source": "github-ref",
      "confidence": 0.95
    },
    {
      "from": "PAN-5905",
      "to": "PAN-5907",
      "type": "unblocks",
      "source": "github-ref",
      "confidence": 0.95
    },
    {
      "from": "PAN-5906",
      "to": "PAN-5907",
      "type": "unblocks",
      "source": "github-ref",
      "confidence": 0.95
    },
    {
      "from": "PAN-5908",
      "to": "PAN-5909",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.9
    },
    {
      "from": "PAN-5972",
      "to": "PAN-6176",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.5
    },
    {
      "from": "PAN-5981",
      "to": "PAN-5905",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.4
    },
    {
      "from": "PAN-5982",
      "to": "PAN-5983",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.6
    },
    {
      "from": "PAN-5983",
      "to": "PAN-5529",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.5
    },
    {
      "from": "PAN-5988",
      "to": "PAN-5987",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.6
    },
    {
      "from": "PAN-5999",
      "to": "PAN-5863",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.5
    },
    {
      "from": "PAN-6000",
      "to": "PAN-6009",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.6
    },
    {
      "from": "PAN-6004",
      "to": "PAN-6284",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.6
    },
    {
      "from": "PAN-6016",
      "to": "PAN-5970",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.5
    },
    {
      "from": "PAN-6079",
      "to": "PAN-6341",
      "type": "informs",
      "source": "github-ref",
      "confidence": 0.8
    },
    {
      "from": "PAN-6089",
      "to": "PAN-6088",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.8
    },
    {
      "from": "PAN-6094",
      "to": "PAN-6091",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.4
    },
    {
      "from": "PAN-6111",
      "to": "PAN-6112",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.9
    },
    {
      "from": "PAN-6112",
      "to": "PAN-4733",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.7
    },
    {
      "from": "PAN-6113",
      "to": "PAN-6114",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.7
    },
    {
      "from": "PAN-6113",
      "to": "PAN-6339",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.5
    },
    {
      "from": "PAN-6117",
      "to": "PAN-6115",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.6
    },
    {
      "from": "PAN-6117",
      "to": "PAN-6116",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.5
    },
    {
      "from": "PAN-6119",
      "to": "PAN-6121",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.95
    },
    {
      "from": "PAN-6125",
      "to": "PAN-6002",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.7
    },
    {
      "from": "PAN-6129",
      "to": "PAN-6123",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.6
    },
    {
      "from": "PAN-6129",
      "to": "PAN-6132",
      "type": "unblocks",
      "source": "ai-inferred",
      "confidence": 0.8
    },
    {
      "from": "PAN-6131",
      "to": "PAN-6132",
      "type": "unblocks",
      "source": "ai-inferred",
      "confidence": 0.85
    },
    {
      "from": "PAN-6133",
      "to": "PAN-6131",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.6
    },
    {
      "from": "PAN-6139",
      "to": "PAN-6141",
      "type": "contains",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-6139",
      "to": "PAN-6150",
      "type": "contains",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-6139",
      "to": "PAN-6601",
      "type": "contains",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-6139",
      "to": "PAN-6602",
      "type": "contains",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-6139",
      "to": "PAN-6603",
      "type": "contains",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-6139",
      "to": "PAN-6604",
      "type": "contains",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-6141",
      "to": "PAN-6523",
      "type": "unblocks",
      "source": "ai-inferred",
      "confidence": 0.9
    },
    {
      "from": "PAN-6141",
      "to": "PAN-6601",
      "type": "unblocks",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-6141",
      "to": "PAN-6603",
      "type": "unblocks",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-6141",
      "to": "PAN-6604",
      "type": "unblocks",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-6150",
      "to": "PAN-6523",
      "type": "unblocks",
      "source": "ai-inferred",
      "confidence": 0.9
    },
    {
      "from": "PAN-6150",
      "to": "PAN-6569",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.6
    },
    {
      "from": "PAN-6150",
      "to": "PAN-6570",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.6
    },
    {
      "from": "PAN-6150",
      "to": "PAN-6619",
      "type": "informs",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-6302",
      "to": "PAN-6303",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.5
    },
    {
      "from": "PAN-6341",
      "to": "PAN-6338",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.5
    },
    {
      "from": "PAN-6393",
      "to": "PAN-6394",
      "type": "contains",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-6393",
      "to": "PAN-6395",
      "type": "contains",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-6393",
      "to": "PAN-6396",
      "type": "contains",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-6393",
      "to": "PAN-6397",
      "type": "contains",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-6393",
      "to": "PAN-6398",
      "type": "contains",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-6394",
      "to": "PAN-3498",
      "type": "informs",
      "source": "github-ref",
      "confidence": 0.8
    },
    {
      "from": "PAN-6394",
      "to": "PAN-6395",
      "type": "unblocks",
      "source": "github-ref",
      "confidence": 0.95
    },
    {
      "from": "PAN-6394",
      "to": "PAN-6398",
      "type": "unblocks",
      "source": "github-ref",
      "confidence": 0.95
    },
    {
      "from": "PAN-6395",
      "to": "PAN-6396",
      "type": "unblocks",
      "source": "github-ref",
      "confidence": 0.95
    },
    {
      "from": "PAN-6395",
      "to": "PAN-6398",
      "type": "unblocks",
      "source": "github-ref",
      "confidence": 0.95
    },
    {
      "from": "PAN-6396",
      "to": "PAN-6397",
      "type": "unblocks",
      "source": "github-ref",
      "confidence": 0.95
    },
    {
      "from": "PAN-6423",
      "to": "PAN-5079",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.4
    },
    {
      "from": "PAN-6464",
      "to": "PAN-6114",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.4
    },
    {
      "from": "PAN-6505",
      "to": "PAN-6141",
      "type": "contains",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-6505",
      "to": "PAN-6150",
      "type": "contains",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-6505",
      "to": "PAN-6507",
      "type": "contains",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-6505",
      "to": "PAN-6508",
      "type": "contains",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-6505",
      "to": "PAN-6509",
      "type": "contains",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-6505",
      "to": "PAN-6523",
      "type": "contains",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-6505",
      "to": "PAN-6601",
      "type": "contains",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-6505",
      "to": "PAN-6602",
      "type": "contains",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-6505",
      "to": "PAN-6603",
      "type": "contains",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-6505",
      "to": "PAN-6604",
      "type": "contains",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-6507",
      "to": "PAN-6523",
      "type": "unblocks",
      "source": "ai-inferred",
      "confidence": 0.9
    },
    {
      "from": "PAN-6508",
      "to": "PAN-6523",
      "type": "unblocks",
      "source": "ai-inferred",
      "confidence": 0.9
    },
    {
      "from": "PAN-6509",
      "to": "PAN-6523",
      "type": "unblocks",
      "source": "ai-inferred",
      "confidence": 0.9
    },
    {
      "from": "PAN-6527",
      "to": "PAN-6464",
      "type": "informs",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-6569",
      "to": "PAN-6619",
      "type": "informs",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-6586",
      "to": "PAN-6582",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.6
    },
    {
      "from": "PAN-6586",
      "to": "PAN-6583",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.6
    },
    {
      "from": "PAN-6586",
      "to": "PAN-6584",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.6
    },
    {
      "from": "PAN-6587",
      "to": "PAN-6582",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.6
    },
    {
      "from": "PAN-6587",
      "to": "PAN-6583",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.6
    },
    {
      "from": "PAN-6587",
      "to": "PAN-6584",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.6
    },
    {
      "from": "PAN-6588",
      "to": "PAN-6589",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.5
    },
    {
      "from": "PAN-6600",
      "to": "PAN-6612",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.6
    },
    {
      "from": "PAN-6600",
      "to": "PAN-6621",
      "type": "informs",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-6600",
      "to": "PAN-6623",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.6
    },
    {
      "from": "PAN-6601",
      "to": "PAN-6602",
      "type": "unblocks",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-6601",
      "to": "PAN-6603",
      "type": "unblocks",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-6601",
      "to": "PAN-6604",
      "type": "unblocks",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-6602",
      "to": "PAN-6604",
      "type": "unblocks",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-6603",
      "to": "PAN-6604",
      "type": "unblocks",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-6604",
      "to": "PAN-6523",
      "type": "unblocks",
      "source": "ai-inferred",
      "confidence": 0.8
    },
    {
      "from": "PAN-6605",
      "to": "PAN-6509",
      "type": "informs",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-6605",
      "to": "PAN-6523",
      "type": "unblocks",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-6610",
      "to": "PAN-3016",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.75
    },
    {
      "from": "PAN-6619",
      "to": "PAN-6523",
      "type": "informs",
      "source": "ai-inferred",
      "confidence": 0.8
    },
    {
      "from": "PAN-6621",
      "to": "PAN-6623",
      "type": "unblocks",
      "source": "ai-inferred",
      "confidence": 0.85
    },
    {
      "from": "PAN-750",
      "to": "PAN-769",
      "type": "unblocks",
      "source": "github-ref",
      "confidence": 0.95
    }
  ]
}
```
