# Backlog Sequence

_Last sequenced: 2027-01-02T14:51:00.000Z · model: claude-opus-5-6 · open: 909_


| rank | issue | size | importance | condition | epic | depends-on | zones | why |
|------|-------|------|------------|-----------|------|------------|-------|-----|
| 1 | PAN-7941 | XL | medium | ok | ✓ |  |  | Epic: redesign the phone app and close the gaps to T3 Code, in 20 children. Planning only until the design review. |
| 2 | PAN-8111 | M | high | ok |  |  | terminal-delivery (0.90) | A keyed tmux retry can press Enter on text the operator typed; two callers race over a temporary marker. |
| 3 | PAN-8203 | XL | high | ok | ✓ |  |  | Epic: agent fleets. One coordinator sends work to specialist agents of others, without pairing machines. |
| 4 | PAN-8572 | M | high | ok |  |  | release-tooling (0.30) | Release 0.105.0: a privacy evidence row for about 50 merges, a list of words to approve, and one release order. |
| 5 | PAN-8565 | M | high | ok |  |  | acp-harness (0.60), costs (0.40), model-catalog (0.90) | Offer Grok 5 (beta) for the xAI key and in Grok Build, work with its CLI 2.x, and say plainly who has access. |
| 6 | PAN-8573 | M | medium | ok |  |  | backlog-sequencer (0.80), project-home (0.40) | Backlog rows are empty for seconds after opening the page; its data can take 2 to 14 s. Draw the known ID and title at once. |
| 7 | PAN-8567 | M | medium | ok |  |  | composer-chat (0.50), mobile-app (0.80) | Phone app: show the model of a conversation, and continue it with another model through a hand-off. |
| 8 | PAN-8568 | S | medium | ok |  |  | mobile-app (0.70) | Phone app: a tap into a field with small text zooms the page for good. Use 16 px text on every phone screen. |
| 9 | PAN-8555 | S | medium | ok |  |  | accessibility (0.50) | Dark mode: board cards have an almost white outline, because a color class makes no CSS. Merged; being verified. |
| 10 | PAN-8557 | XS | medium | ok |  |  | e2e-specs (0.50) | The browser test of the full top bar failed by chance: the page wrote its own count over the test's. Merged; being verified. |
| 11 | PAN-8574 | XL | medium | ok |  |  | library (0.90) | Library 1/5: a shared catalog of books and standards, and a bookshelf with rules for each project. The other four build on it. |
| 12 | PAN-8575 | L | medium | ok |  | PAN-8574 | library (0.60), memory (0.40) | Library 2/5: give agents the passages that fit, and check every citation. Needs the catalog of PAN-8574. |
| 13 | PAN-8196 | L | low | ok |  |  | bots (0.60), connect-integrations (0.50) | Managed bots: Feishu, Lark and macOS Messages on the machine of the bot. After PAN-8194. |
| 14 | PAN-8577 | M | low | ok |  | PAN-8574 | library (0.60) | Library 4/5: share a reading list with notes, without the books. Needs the bookshelves of PAN-8574; can run beside PAN-8575. |
| 15 | PAN-8576 | L | medium | ok |  | PAN-8574, PAN-8575 | library (0.70), memory (0.80) | Library 3/5: memory facts cite a passage and record adopt, adapt or reject. Needs the references of PAN-8574 and PAN-8575. |
| 16 | PAN-8578 | L | low | ok |  | PAN-8574, PAN-8575, PAN-8576, PAN-8577 | library (0.50) | Library 5/5: handbook, tutorials and reference. Needs PAN-8574 to PAN-8577 for its last check; drafts can start earlier. |
| 17 | PAN-7156 | L | critical | ok |  |  | agent-liveness (0.50), host-memory (0.80), verification-gates (0.70) | The operator had to reboot: agent work has no CPU, disk or memory limits. Add a low-priority slice, PSI holds and a pause-all action. |
| 18 | PAN-7436 | XL | high | ok | ✓ |  |  | Epic: at most 20 automatic GitHub looks in the first 5 minutes, few connections. No open part is left: verify, then close. |
| 19 | PAN-5527 | M | high | needs-refinement |  |  | conversation-runtime (0.50), xbrief-planning (0.50) | Overlaps merged PAN-5526 (consent field, unread marker); unique part is resuming a promotion interrupted by a dashboard death. |
| 20 | PAN-6008 | S | high | ok |  |  | terminal-delivery (0.50) | Refused pan tell (open dialog) is never redelivered and its backup is named .delivered; handoff reports to the Flywheel were lost. |
| 21 | PAN-6012 | M | high | ok |  |  | agent-liveness (0.50), remote-fly (0.50), terminal-delivery (0.50) | Remote Fly kickoff pasted but never submitted after echo-confirm 502; machine billed idle 16h. Confirm turn start, read remote liveness. |
| 22 | PAN-6077 | S | high | ok |  |  | agent-isolation (0.50) | Security follow-up to PAN-5986: agent tokens can list every pending request; conversation delivery dir not bound to its id. |
| 23 | PAN-6099 | S | high | ok |  |  | terminal-delivery (0.50) | Peer dashboard with own OVERDECK_HOME reuses shared 'overdeck' tmux socket and rewrites its global HOME; agents could get wrong home |
| 24 | PAN-7907 | S | high | ok |  |  | agent-hooks (0.50), xbrief-planning (0.60) | A second dashboard writes its planning launcher and context files into ~/.overdeck of the main home. Same class as PAN-6099. |
| 25 | PAN-6123 | XS | high | ok |  |  | agent-isolation (0.50) | Isolation read-deny names old browser-profiles path; real profiles dir (cookies) is readable by isolated agents. One-line fix + test. |
| 26 | PAN-6125 | M | high | ok |  |  | agent-hooks (0.50), agent-isolation (0.50) | Follow-ups to closed PAN-6110: hook install follows symlinks, transient git-dir names leave placeholders (MERGE_HEAD). Overlaps PAN-6002. |
| 27 | PAN-6335 | S | high | ok |  |  | anywhere-account (0.50) | Prod sign-in confirm page hands off to the native app by meta-refresh; Android Custom Tabs may block it. Verify on a device now. |
| 28 | PAN-6543 | M | high | ok |  |  |  | 15 unsettled CodeRabbit findings on merged PAN-630 ACLs, several Major (stale member streams, unchecked stop result). |
| 29 | PAN-5833 | M | high | ok |  |  | reload-deploy (0.50) | 18 unsettled CodeRabbit findings (6 major) on the merged boot resume dialog: stop-during-startup block, incident overwrite. |
| 30 | PAN-5381 | S | high | needs-refinement |  |  |  | Project roots are cached (PAN-5812), the pull request sync is repaired (PAN-7548). Check loadIssueStatesForProject, then close. |
| 31 | PAN-7857 | XS | high | ok |  |  | dependency-updates (0.90), release-tooling (0.40) | node-forge 1.5.0 ends six accepted high advisories. Do it on 2027-01-03: from 01-04 CI and the release check refuse them. |
| 32 | PAN-5913 | S | high | needs-refinement |  |  | merge-door (0.50), pipeline-state (0.50), spanning-members (0.50) | Polyrepo merge run that finds no changed repos ends with no merge.completed or merge.failed; journal outcome undecided. |
| 33 | PAN-8041 | S | high | ok |  |  | xbrief-planning (0.70) | pan task done does not find the plan in a handoff worktree, so supervised work cannot close its items by the command. |
| 34 | PAN-6009 | S | high | ok |  |  | merge-door (0.50) | UAT promote follow-ups from the #6003 review: abandon/resume race (re-check then 409), two untested guards, no-head batches. |
| 35 | PAN-5899 | S | high | ok |  |  | connect-integrations (0.50), pipeline-state (0.50), review-pipeline (0.50) | Merged-PR guard gaps after #5861: /trigger route still refuses follow-ups, ancestor heads count as follow-ups, journal prefix. |
| 36 | PAN-6094 | M | high | ok |  |  | costs (0.50) | Unpriced models record no cost event at all (~524k requests lost); record tokens with cost null + priced:false and re-price later |
| 37 | PAN-5969 | S | high | ok |  |  | agent-hooks (0.50), costs (0.50) | Hook heartbeats that time out stay buffered until the agent next fires a hook, so runtime state goes stale on a busy dashboard. |
| 38 | PAN-5971 | S | high | needs-refinement |  |  | agent-hooks (0.50) | Mostly done by PAN-7178 (#7196): an index line is added on a session change or once a minute, not per call. Verify and close. |
| 39 | PAN-6084 | S | high | ok |  |  | agent-isolation (0.50), setup-onboarding (0.50) | GET /api/prerequisites probes bwrap/socat (sha256, up to 5x10s pkg-manager probes) per request even when isolation is unused. |
| 40 | PAN-7169 | L | high | ok |  |  | cliproxy (0.50), local-models (0.50), plan-usage (0.60) | 82 fetches in 67 files can still hang forever on a body read; move them to withRequestLimit. PAN-7164's helper is on main: unblocked. |
| 41 | PAN-7372 | M | high | ok |  |  |  | Each start looks up session ids of 4,279 stopped agents before the server listens: 1.7 s or more; target 200 ms. |
| 42 | PAN-7102 | M | high | needs-refinement |  |  | agent-liveness (0.50), flywheel (0.60) | Deacon can't read tracker labels, so every autonomous start is refused; decide: feed it labels or delete the path. |
| 43 | PAN-6556 | M | high | ok |  |  | codex-runtime (0.50), lanes (0.50) | Closed gauntlet runs leave ~100 Codex app-servers alive (~11 GiB RAM), starving other projects' test gates. Needs safe close-and-release. |
| 44 | PAN-5970 | M | high | ok |  |  | conversation-list (0.50) | Conversation list builds re-read ~200 non-live rows each time; cache per-row reads so the first list after a reload is under 3 s. |
| 45 | PAN-6088 | M | high | ok |  |  | post-merge-closeout (0.50), reload-deploy (0.50), review-pipeline (0.50) | Reaper follow-ups from #6085: overlapping passes after Cloister restart, reviewer dispatch on closed issue, error surfacing |
| 46 | PAN-6210 | S | high | ok |  |  | agent-isolation (0.50) | 8 CodeRabbit findings on merged PAN-6196: isolation Settings save can drop sibling agents values and shows values the launcher ignores. |
| 47 | PAN-6504 | XS | high | ok |  |  | reload-deploy (0.50) | Negative 'harness not installed' result is cached for the process life; spawns fail after install until dashboard restart. |
| 48 | PAN-8469 | S | high | needs-refinement |  |  | github-api (0.50) | With only gh auth login, no single GitHub issue text can be read, so bots cannot start work. Decide whose account comments. |
| 49 | PAN-6016 | S | high | ok |  |  | conversation-runtime (0.50), lanes (0.50) | Archive remote-lane stand-ins locally when the owner archives them, so the 2 s list refresh stops reading 23 hidden rows. |
| 50 | PAN-6332 | S | high | ok |  |  | anywhere-account (0.50) | Agent-driven browser tabs can open account.overdeck.ai and GitHub OAuth authorize pages; add navigation-policy deny rules. |
| 51 | PAN-6334 | S | high | ok |  |  | anywhere-account (0.50) | resolveSignIn runs before the #6314 confirm step, so an abandoned sign-in still creates users rows; resolve only after confirm. |
| 52 | PAN-8109 | S | high | ok |  |  | conversation-runtime (0.30), flywheel (0.40) | The Flywheel still compacts at 1 M tokens from an old launch value; about 30 to 50 dollars a day. Doctor should name such sessions. |
| 53 | PAN-8108 | M | high | ok |  |  | terminal-delivery (0.30) | Agents print whole files: output above 8,000 characters costs about 207 dollars a day. Measure first, then limit by role. |
| 54 | PAN-6494 | S | high | ok |  |  | lanes (0.50) | 8 CodeRabbit findings (2 Major) on merged PAN-6481 lanes memo fix: read failures cached as valid, stale builds eat the next deadline. |
| 55 | PAN-6539 | S | high | ok |  |  |  | 8 CodeRabbit findings (5 Major) on merged PAN-6514 merge gate: check not bound to merging artifact, bad values disable enforcement. |
| 56 | PAN-6499 | S | high | ok |  |  | agent-hooks (0.50), conversation-runtime (0.50), costs (0.50) | 5 CodeRabbit findings on merged PAN-6461 PR #6498: hook records first-write cost keys against an unverified archive replacement. |
| 57 | PAN-8305 | XS | high | ok |  |  | bots (0.40), conversation-runtime (0.40) | 1 Major CodeRabbit finding on merged PAN-8188 PR #8296: the conversation list may disclose information. Check it first. |
| 58 | PAN-8527 | S | high | ok |  |  | approval-gate (0.40), connect-integrations (0.50) | 2 CodeRabbit findings on merged PAN-8477 PR #8522: a Major and a Minor claim of an authorization bypass. Check the Major first. |
| 59 | PAN-8396 | M | high | ok |  |  | bots (0.80), costs (0.40), memory (0.30) | 22 CodeRabbit findings on merged PAN-8193 PR #8395; 6 Major: possible open access to bot costs, and gaps in the spending limits. |
| 60 | PAN-8513 | S | medium | ok |  |  | e2e-specs (0.90) | Ask a fresh test dashboard for its first data once: the first page then needs 1.4 s, not 5.6 s. Follow-up of merged PAN-8511. |
| 61 | PAN-8403 | M | high | ok |  |  | delegation (0.80), skills (0.40) | 17 CodeRabbit findings on merged PAN-8214 PR #8400; 4 Major: a retry can start a second worker, a failed cancel cannot be repeated. |
| 62 | PAN-6502 | S | high | ok |  |  |  | 7 Minor CodeRabbit findings on merged PAN-6483 PR #6501: git-dir-fs fast-path fingerprint misses upstream/remote refs and inherited config. |
| 63 | PAN-4675 | S | critical | ok |  |  | github-api (0.50), merge-door (0.50), post-merge-closeout (0.50) | One transient gh label timeout aborts post-merge lifecycle; merge door replies Already merged, so the issue can never close. |
| 64 | PAN-4705 | S | high | ok |  |  | verification-gates (0.50) | quality-gate-admission test leaks a poller past afterEach rmSync; unhandled ENOENT fails unrelated PR CI shards. |
| 65 | PAN-8531 | S | medium | ok |  |  | e2e-specs (0.80) | Three browser specs outside CI fail on main; on a phone a toast also covers the buttons of an open dialog. |
| 66 | PAN-7395 | M | high | ok |  |  | ci-workflows (0.80) | All 10 test shards and one lint job exceed the 480 s budget: root 648 to 869 s, e2e 820 to 972 s. Every PR waits for them. |
| 67 | PAN-8544 | XS | medium | ok |  |  | e2e-specs (0.50) | One flaky failure of the PAN-8316 spec on main. PAN-8540, which looked for the cause, is closed. Close it if it does not fail again. |
| 68 | PAN-8266 | XS | medium | ok |  |  | ci-workflows (0.40) | bare-host-macos failed on main twice and passed on a rerun. PAN-8521, which repairs the cause, is closed; check if it returns. |
| 69 | PAN-8561 | S | medium | ok |  |  | accessibility (0.30), e2e-specs (0.70) | The contrast test of all pages takes up to 144 s in CI, over its own limit of 90 s. Measure where the time goes, then shorten it. |
| 70 | PAN-6093 | S | high | needs-refinement |  |  | agent-isolation (0.50), costs (0.50) | Agent tokens lack read:costs yet get cost fields on /ws/rpc and SSE; policy (allow vs redact) is undecided in the issue |
| 71 | PAN-8119 | S | high | ok |  |  | memory (0.80) | Memory recovery sends transcript text to a provider although observations are switched off. |
| 72 | PAN-8116 | S | high | ok |  |  | memory (0.60) | Full prompts are stored in daily logs for ever, also when retrieval is off; 1.1 GB so far. |
| 73 | PAN-8223 | M | medium | ok |  |  | anywhere-account (0.70) | Take the paid Anywhere plans live, step by step. PAN-8156 is merged. Most steps need the operator's own yes. |
| 74 | PAN-6117 | XS | high | ok |  |  | verification-gates (0.50) | Quality-gate log mixes admission wait with run time; record waitMs and runMs separately so queue tuning can be measured. |
| 75 | PAN-6301 | S | high | ok |  |  | agent-isolation (0.50) | Invert the isolated-token /ws/rpc method restriction to default-deny, matching the HTTP fence, so new RPCs start closed. |
| 76 | PAN-6302 | XS | high | ok |  |  | agent-isolation (0.50), order-books (0.50) | Pin ORDER_GET_PATH in the isolated-agent fence to the exact order-book read routes so a new /api/orders/<word> GET is not opened. |
| 77 | PAN-7539 | S | medium | ok |  |  | github-api (0.30) | 3 CodeRabbit findings on merged PAN-7515 PR #7528; 1 Major: on a first visit the page's reads wait for a session mint without a limit. |
| 78 | PAN-8375 | S | medium | ok |  |  | conversation-runtime (0.50), mobile-app (0.30), needs-you (0.90) | 4 CodeRabbit findings on merged PAN-8359 PR #8370; 1 Major: a resume counts as a success before its state is saved. |
| 79 | PAN-6586 | M | high | ok |  |  |  | Convert 17 sleep-then-assert waits in 12 test files to eventually()/fake timers; each is a CI flake. Needs PAN-6580 helper. |
| 80 | PAN-6561 | XS | high | ok |  |  | agent-liveness (0.50), verification-gates (0.50) | Flaky admission test misses its 4 s real-time drive budget under load; reddens unrelated PRs' CI shards. Small budget/fake-time fix. |
| 81 | PAN-6587 | M | high | ok |  |  |  | Move 13 elapsed-time assertions (11 files) out of the 5 s unit run or onto fake time; flake source. Needs PAN-6580 ratchet. |
| 82 | PAN-4555 | XS | medium | ok |  |  | costs (0.50) | Date gate passed 2026-12-01: raise gemini-4-argon and gemini-4-carbon pricing rows to list rates; costs read at half today. |
| 83 | PAN-4572 | M | medium | ok |  |  |  | Residual re-render offenders PAN-4560 profiled but left: unmemoized deck rows, App 5 s poll, clock/selector identity bugs. |
| 84 | PAN-8107 | M | medium | ok |  |  |  | A time stamp at the end of the system prompt may make each agent start miss the cache; up to 30 dollars a day. Measure first. |
| 85 | PAN-5180 | M | medium | ok |  |  |  | Tab-open REST burst (~45 requests) delays every client 1.0-1.4 s; uncached prerequisite and status probes. |
| 86 | PAN-7356 | M | medium | ok |  |  | conversation-runtime (0.40) | First switch to a conversation took over 300 ms in 2 of 13 tries (max 325). Record when the first frame arrives, then fix that part. |
| 87 | PAN-7187 | S | medium | ok |  |  | costs (0.40) | overdeck.db has no planner statistics, so SQLite read a 2.3M-row table for one query (up to 3.6 s); add a measured PRAGMA optimize. |
| 88 | PAN-6340 | S | medium | ok |  |  | review-pipeline (0.50) | Superseded review runs leave a review.md with a Verdict line the journal never recorded; mark superseded runs and stamp verdicts. |
| 89 | PAN-6623 | S | medium | ok |  |  | e2e-specs (0.50), left-column (0.70) | PAN-6621 excluded the left-column divider spec from CI; fix its geometry/pointer flakes over 40 runs and remove the exclusion marker. |
| 90 | PAN-8367 | M | medium | ok |  |  | acp-harness (0.90), needs-you (0.40) | OpenCode: its question tool always fails in Overdeck, so the operator never sees the question. |
| 91 | PAN-8368 | M | medium | ok |  |  | acp-harness (0.90), needs-you (0.40) | Antigravity: a question arrives as plain chat text, so Needs you and the phone show nothing. |
| 92 | PAN-8344 | M | medium | ok |  |  | conversation-runtime (0.80), mcp-surface (0.40), terminal-delivery (0.60) | Stop only the running turn of a Claude Code or Codex conversation, as with Pi. |
| 93 | PAN-5962 | S | medium | ok |  |  | session-vault (0.50) | vault-service: a cycle that resumes after stopVaultService recreates and starts a sync loop, which later runs beside the new one. |
| 94 | PAN-4708 | M | high | needs-refinement |  |  |  | docs.json nav is a hot file: concurrent docs PRs conflict, each costing a merge-main and re-review. Pick a fix option first. |
| 95 | PAN-6124 | M | high | ok |  |  | browser-host (0.50) | Low-severity browser-stream follow-ups after PAN-6038: prompt focus, unbounded input, viewer caps. Item 6 must land before P6 agent access. |
| 96 | PAN-6303 | S | high | ok |  |  | order-books (0.50) | Order-book read tools pass ?project=, so an agent can read any project's order books; scope to the caller or document it. |
| 97 | PAN-6333 | XS | medium | ok |  |  | anywhere-account (0.50) | Pin that the sign-in confirm endpoint rejects a request with no Origin header; behavior is correct today, only the test is missing. |
| 98 | PAN-3566 | XS | critical | ok |  |  | agent-liveness (0.50), reload-deploy (0.50), review-pipeline (0.50) | Test-role launcher execs claude with no user prompt, so the role boots an idle REPL — the deterministic producer of zombie test agents. |
| 99 | PAN-3050 | S | high | ok |  |  | post-merge-closeout (0.50) | Reaper's full-stack tier never fires for any project: it JSON-parses Docker's label string, so compose project is always undefined. |
| 100 | PAN-5537 | M | high | ok |  |  | review-pipeline (0.50) | Nothing emits review.approved, so the test role and browser UAT never run after review approval; re-emit it or retire the step. |
| 101 | PAN-6064 | S | high | ok |  |  | browser-host (0.50) | Browser host (merged #6061): orphan-Chromium cleanup kills by args substring and the host lock is not atomic. |
| 102 | PAN-6120 | M | high | ok |  |  | acp-harness (0.50), agent-liveness (0.50), plan-usage (0.50) | PAN-6057 follow-ups: Cancel scope, staggered resumes with PSI check, ACP 429 over-detection, deacon nudge overlap; S4 merged. |
| 103 | PAN-6119 | S | high | ok |  |  | codex-runtime (0.50), plan-usage (0.50), reload-deploy (0.50) | PAN-6058 review follow-ups: idle-check vs restart race kills a starting turn; Codex login identity falls back to literal 'oauth'. |
| 104 | PAN-3524 | M | critical | needs-refinement |  |  | agent-liveness (0.50), review-pipeline (0.50), verification-gates (0.50) | A server-owned --changed verification loop relaunches through deacon freeze, review abort, pause and operator stop; peaked at 78 workers. |
| 105 | PAN-3946 | S | critical | ok |  |  | review-pipeline (0.50) | Review request treats an APPROVED review on an older commit as "already passed"; newer commits ride an old approval |
| 106 | PAN-5632 | S | high | ok |  |  | verification-gates (0.50) | Verification calls a target-branch merge with extra edits synced, so a pass is adopted for unverified edits; compare merge-tree. |
| 107 | PAN-2954 | XS | critical | ok |  |  | agent-liveness (0.50), gitlab-forge (0.50), post-merge-closeout (0.50) | postMergeLifecycle refuses GitLab projects |
| 108 | PAN-6571 | S | high | ok |  |  | backlog-sequencer (0.50) | Backlog sequencer takes process.cwd() as project root, so a dashboard run from a workspace commits sequence.md to its feature branch. |
| 109 | PAN-8106 | XS | medium | ok |  |  | backlog-sequencer (0.90) | Decided by the owner: one automatic sequencer pass a day instead of every 4 hours; saves about 7 dollars a day. |
| 110 | PAN-6023 | S | high | ok |  |  | setup-onboarding (0.50) | Fresh install: first Claude Code agent stalls on the first-run trust screen while the dashboard reports ready; prompt never lands. |
| 111 | PAN-6091 | M | medium | ok |  |  | codex-runtime (0.50), costs (0.50) | events.jsonl has 180,777 byte-identical duplicate rows (~$12.4k phantom); archive append is not idempotent across processes |
| 112 | PAN-7211 | S | medium | ok |  |  | agent-hooks (0.80), costs (0.90) | A turn's last message is recorded late or never: the Stop hook records no cost. The time stamp part is fixed on main. |
| 113 | PAN-8115 | S | high | ok |  |  | memory (0.80) | The daily cost cap for memory extraction is not read on normal calls; a fixed 5 dollars counts instead. |
| 114 | PAN-6025 | S | high | ok |  |  | setup-onboarding (0.50) | Fresh install shows a red Linear 'API key not found' error because the built-in default sets trackers.primary to linear. |
| 115 | PAN-4240 | S | critical | ok |  |  | agent-liveness (0.50), post-merge-closeout (0.50), spanning-members (0.50) | Reaper rm -rf's workspaces of closed issues: unmerged polyrepo branches, and (Nov 4) untracked evidence after a merged MR. |
| 116 | PAN-3565 | M | critical | ok |  |  | agent-liveness (0.50), review-pipeline (0.50), terminal-delivery (0.50) | Failed review spawn wedges 'starting', and an all-lanes infra failure is synthesized as a real CHANGES REQUESTED verdict. |
| 117 | PAN-3554 | M | critical | needs-refinement |  |  | ci-workflows (0.50) | Red main has no mechanical owner: it hid for ~5h because the merge gate renders red main as an empty queue, not an alarm. |
| 118 | PAN-6132 | L | high | ok |  |  | agent-isolation (0.50) | Isolation stays off until a sandboxed agent runs plan to merge-main with zero operator prompts; needs an E2E test over SSH remotes. |
| 119 | PAN-4241 | XS | high | ok |  |  | spanning-members (0.50) | computeWorkspaceRepoRoots joins an absolute repoPath, so polyrepo repos named unlike their path (fe/frontend) are skipped by pan task done. |
| 120 | PAN-7360 | M | medium | needs-refinement |  |  | ci-workflows (0.90) | Skip 3 frontend shards when nothing they import changed. First measure PAN-7336 over 2 working days and 40 CI runs, then decide. |
| 121 | PAN-5167 | S | critical | ok |  |  | github-api (0.50), post-merge-closeout (0.50) | Post-merge lifecycle refuses forever on one transient GitHub fetch failure; agent stays running and close-out is blocked. |
| 122 | PAN-6083 | M | high | ok |  |  | post-merge-closeout (0.50), spanning-members (0.50) | Polyrepo close-out rm -r's the wrapper after git worktree remove fails, leaving stale worktree entries in every member repo. |
| 123 | PAN-3085 | XS | critical | needs-refinement |  |  | agent-liveness (0.50), review-pipeline (0.50) | Review feedback is written to .overdeck/feedback but agents and the deacon merge gate are pointed at a nonexistent .pan/feedback. |
| 124 | PAN-3653 | M | critical | ok |  |  | ci-workflows (0.50), swarm-strike (0.50) | A strike blocked on red main has no owner that wakes it when main goes green; the session stays alive so recover refuses it. |
| 125 | PAN-6082 | M | high | ok |  |  | gitlab-forge (0.50), post-merge-closeout (0.50) | DoD gate never reads a GitLab MR's merge commit, so close-out skips rows 6 (on main) and 8 (deployed) for every GitLab issue. |
| 126 | PAN-3805 | S | critical | needs-refinement |  |  | codex-runtime (0.50) | Codex idle poke spawns codex exec instead of the app-server door; failed sends still tick the counter and pause healthy agents |
| 127 | PAN-5139 | M | critical | ok |  |  | reload-deploy (0.50) | pan reload refuses both generations when the pan shim points at the non-live generation; deploys stall. |
| 128 | PAN-3560 | M | critical | ok |  |  | review-pipeline (0.50), terminal-delivery (0.50) | PTY supervisor overloads under concurrent review convoys; fleet-wide 502 'input echo confirmation failed' kills resumes and feedback. |
| 129 | PAN-4439 | S | high | ok |  |  | anywhere-account (0.50), ci-workflows (0.50), github-api (0.50) | CI relay has no backstop for webhooks missed during pan reload; red test jobs never reach the agent, PRs stall |
| 130 | PAN-3500 | S | critical | ok |  |  | review-pipeline (0.50) | A review sub-role edited seven tracked files after writing its report and the changes were auto-committed into the feature history. |
| 131 | PAN-3313 | S | critical | ok |  |  | cliproxy (0.50) | A transient upstream stream error benches CLIProxy's only auth: ~70% of GPT-routed inference 503s with a message that blames credentials. |
| 132 | PAN-4391 | S | high | ok |  |  | spanning-members (0.50) | pan worker run fails in polyrepo workspaces because the root is not a git repo; delegation is broken for MYN |
| 133 | PAN-2706 | M | high | needs-refinement |  |  |  | Ghost test sessions absorb every test dispatch |
| 134 | PAN-5228 | S | high | ok |  |  | pipeline-state (0.50), review-pipeline (0.50) | Advisory CodeRabbit journal entries land last and hide stalled reviews from recoverStalledReviews and other last-entry readers. |
| 135 | PAN-5661 | S | high | ok |  |  | flywheel (0.50), needs-you (0.60) | Issue panel now says when a question is waiting (PAN-7201, #7224). Verify, then fix 'Planning what to build' on idle unplanned issues. |
| 136 | PAN-8158 | XL | high | ok | ✓ |  |  | Epic: the first hour. Install, sign in to one AI account, create something, without a terminal, on every system. |
| 137 | PAN-5823 | S | high | ok |  |  |  | pan hygiene --fix-safe deletes remote branches by name match alone; check tip equals merged headRefOid before deleting. |
| 138 | PAN-4550 | XS | medium | ok |  |  |  | Two unit tests read host state (DASHSCOPE_BASE_URL, git-ignored .map files), so pan release check reports false reds locally |
| 139 | PAN-3532 | S | medium | ok |  |  | ci-workflows (0.50) | Cleanup after PAN-7175: repair the 8 excluded frontend test files and delete the old subset list. PAN-7175 is on main: unblocked. |
| 140 | PAN-4566 | S | high | ok |  |  | reload-deploy (0.50) | A failed replayEvents leaves the coordinator un-bootstrapped; tab defers live events with no banner. PAN-4559 fallback has landed. |
| 141 | PAN-5653 | S | high | ok |  |  |  | 3 CodeRabbit findings on merged PAN-5648; 2 Major: stack lock does not fence a stale holder, file-lock release can delete a new lock. |
| 142 | PAN-7118 | L | medium | needs-refinement |  |  | spanning-members (0.90), ticket-workspace-page (0.70) | A ticket holds one PR per project, so a second PR in a repo is left out of its merge count and close. PAN-6979 has merged: unblocked. |
| 143 | PAN-7111 | M | medium | ok |  |  | resources-page (0.90) | Resources body scrolls +288 px at 480 px and hides 41 controls; tested container-query design. PAN-7060's sweep helper is on main. |
| 144 | PAN-4552 | M | high | ok |  |  | setup-onboarding (0.50) | Fresh-host setup errors still say 'edit config'/'run X'; audit each to auto-fix or one click, and find other first-launch dialogs |
| 145 | PAN-8022 | S | medium | ok |  |  | needs-you (0.90) | File paths in a Needs you question are plain text; make them links with the usual right-click menu. |
| 146 | PAN-8100 | S | medium | ok |  |  | composer-chat (0.60) | Links to sandbox:/mnt/data files in a conversation look clickable but do nothing; old messages are hit too. |
| 147 | PAN-8181 | XS | medium | ok |  |  | conversation-runtime (0.40) | A background command ended with TaskStop stays "running" above the composer for 30 minutes. Cause and fix are named. |
| 148 | PAN-7133 | S | medium | ok |  |  | order-books (0.90) | On touch, a tap on an order-book issue title can fire Remove with no confirmation. The PAN-7060 markup that causes it is on main. |
| 149 | PAN-7070 | S | medium | ok |  |  | top-bar (0.80) | Top bar exception chips keep full text at 768-1279 px and squeeze the crumb to 0-11 px; make them compact. Now unblocked. |
| 150 | PAN-5193 | XS | high | ok |  |  | xbrief-planning (0.50) | PRD-first gate reads a short main stub before the full workspace draft and refuses finalize for epic children. |
| 151 | PAN-8112 | M | high | ok |  |  | memory (0.85) | Memory is written under folder names, but doctor, search and the dashboard read by workspace ID: all 2,780 records differ. |
| 152 | PAN-8113 | S | high | ok |  |  | memory (0.80) | Memory drops Claude user messages stored as plain text, which is most of them (3,038 against 97). |
| 153 | PAN-8118 | S | high | ok |  |  | codex-runtime (0.30), memory (0.80) | The Codex memory reader finds no turns in present transcripts: 0 of 974 messages in 50 files. |
| 154 | PAN-2940 | M | critical | ok |  |  | ci-workflows (0.50) | Three red-mains in one day from direct-push series bypassing PR CI |
| 155 | PAN-8534 | S | high | ok |  |  | pipeline-state (0.40), review-pipeline (0.40) | A failed CI check other than the test job starts the work agent without waiting for free memory. Left over from PAN-8472. |
| 156 | PAN-6193 | M | high | ok |  |  | deft-sageox (0.50) | 11 CodeRabbit findings (7 Major) on merged PAN-4593 Semgrep Platform: token leaks to child envs, secret-redaction YAML gaps. |
| 157 | PAN-3708 | M | critical | ok |  |  | spanning-members (0.50), swarm-strike (0.50) | pan strike dies at git worktree list on a polyrepo wrapper — the urgent-strike escape hatch is unavailable for MYN-class projects. |
| 158 | PAN-3605 | XS | high | ok |  |  |  | Supply chain: lint-effect-diagnostics npx fell back to the registry and ran a squatted unscoped package; pin the scoped local bin. |
| 159 | PAN-5133 | M | high | ok |  |  |  | pan pause cannot hold a planned issue whose deferred work-agent start is retried; no operator door to stop it. |
| 160 | PAN-4792 | S | high | ok |  |  | terminal-delivery (0.50) | Paste guard only knows numbered menus; a failed paste presses Enter into unnumbered selects, silently setting defaultMode=auto. |
| 161 | PAN-8533 | M | high | ok |  |  | terminal-delivery (0.80) | Windows: an agent sometimes does not start, because its start command is typed before Git Bash is ready. |
| 162 | PAN-8048 | S | medium | needs-refinement |  |  | connect-integrations (0.80) | A trigger hook asks for an event again although its text may stand in the composer. The answer to the sender is undecided. |
| 163 | PAN-3557 | S | critical | ok |  |  | github-api (0.50), post-merge-closeout (0.50) | Post-merge label writes have no retry; a 403 hides a merged issue from the verify-on-main sweep while lifecycle reports success. |
| 164 | PAN-3543 | S | critical | ok |  |  | conversation-runtime (0.50) | Completed-handoff agents are unstartable: start, --fresh and reset-session all refuse while the refusal itself recommends --fresh. |
| 165 | PAN-5808 | M | high | ok |  |  | connect-integrations (0.50) | Follow-ups to the merged #5696 tracker-text trust fix: Linear/Jira author mapping, discussion sync, App identity, titles, docs. |
| 166 | PAN-8570 | M | medium | ok |  | PAN-8565 | composer-chat (0.30), model-catalog (0.90) | With an xAI key, no model picker lists the Grok models for a conversation. Start after PAN-8565, which changes the same list. |
| 167 | PAN-8478 | L | medium | needs-refinement |  |  |  | Projects that get patches instead of pull requests: keep one list of what was sent and what the maintainer did with it. |
| 168 | PAN-8494 | M | medium | ok |  |  | approval-gate (0.80), conversation-runtime (0.40) | Planned messages keep who created them; those of another person wait in To approve. PAN-7886, which it builds on, is merged. |
| 169 | PAN-3314 | M | critical | ok |  |  |  | One cgroup holds every agent pane, so a single hungry agent inflates the unit and oomd kills the whole fleet — twice now. |
| 170 | PAN-5996 | M | high | ok |  |  | agent-isolation (0.50) | Isolated agents still read the operator gh token; mint a repo-scoped push credential per agent, then deny the gh config dir. |
| 171 | PAN-5636 | S | medium | ok |  |  | composer-chat (0.50), conversation-runtime (0.50), workspace-docker (0.50) | UI follow-up to PAN-5633: row state word and composer notice (with Hand off) for failed Codex turns; needs 5633's providerError.kind. |
| 172 | PAN-6159 | M | medium | ok |  |  | skills (0.50) | Skills page GET/PUT /api/skills/overrides takes 4-74 s on a busy dashboard (threadpool queueing); 230 ms standalone. Cache the catalog. |
| 173 | PAN-7987 | S | medium | ok |  |  |  | The estimate before a paid search reindex hands an unresolved Promise to the page, and its errors are not caught. |
| 174 | PAN-6213 | M | medium | ok |  |  | composer-chat (0.50), stage-dock (0.50), workspace-docker (0.50) | Stage remounts the visible pane on a split; composer loses focus and the last ~300 ms of typing, including on agent browser_open reveals. |
| 175 | PAN-5997 | M | medium | ok |  |  | agent-isolation (0.50) | Isolated agents can reach any loopback service (CLIProxy, Traefik API); add a port filter that allows only the dashboard port. |
| 176 | PAN-3234 | S | critical | needs-refinement |  |  | agent-liveness (0.50), terminal-delivery (0.50) | Agents freeze indefinitely on blocking choice menus and no health surface notices; the detector is wired only to delivery refusal. |
| 177 | PAN-5642 | M | medium | ok |  |  | review-pipeline (0.50) | Plan-action endpoints accept approval without matching toolUseId; a stale dialog can approve a plan the operator never reviewed. |
| 178 | PAN-5998 | S | medium | needs-refinement |  |  | agent-isolation (0.50), anywhere-account (0.50) | Uncredentialed loopback requests relayed by a local proxy are judged by the relay; relay identification rule still undecided. |
| 179 | PAN-6002 | M | medium | needs-refinement |  |  | agent-isolation (0.50) | Isolated agents can add new top-level files to the shared git dir; a plain deny breaks git, so the fix approach is still open. |
| 180 | PAN-6490 | S | medium | ok |  |  | agent-isolation (0.50) | Isolation exclude block written to shared info/exclude leaks into a worktree added later; could hide a real .gitmodules from git status. |
| 181 | PAN-6004 | XL | high | ok | ✓ |  |  | Epic, isolation layer 2: no operator-authority process runs, installs or builds agent-writable files; layer 1 (#5754) merged. |
| 182 | PAN-5668 | S | medium | needs-refinement |  |  | conversation-runtime (0.50) | Suspected: same-name recreated Codex/ACP/Kimi convs serve old transcript by tmux name; verify, then filter by createdAt |
| 183 | PAN-3118 | S | critical | needs-refinement |  |  | plan-usage (0.50), xbrief-planning (0.50) | Model-specific quota exhaustion is invisible everywhere but the pane: four planning agents read 'running' at $0.00 with no fallback. |
| 184 | PAN-3100 | S | critical | ok |  |  | review-pipeline (0.50) | The test role evaluates the dirty working tree, so a live work agent's uncommitted edits are recorded as the issue's test failure. |
| 185 | PAN-4213 | M | high | ok |  |  | merge-door (0.50), review-pipeline (0.50) | Merge-train follow-ups from #4066 (merged): stamp-vs-pin mismatch, reset --keep can strand agent commits, fetch retry, tests |
| 186 | PAN-5909 | XS | high | ok |  |  | connect-integrations (0.50), review-pipeline (0.50), spanning-members (0.50) | Re-review refusal hint omits the dirty polyrepo member; drop a test-only export. PAN-5881 merged, so unblocked. |
| 187 | PAN-6102 | S | high | ok |  |  | plan-usage (0.50) | Two plan-usage 401 paths never set httpStatus, so they skip the 6h park and hit providers every 15 min; small fix with tests. |
| 188 | PAN-3043 | S | critical | needs-refinement |  |  | acp-harness (0.50), plan-usage (0.50) | Provider health is probed only at spawn, so a mid-run 403 quota refusal leaves an agent 'running' for days holding a slot. |
| 189 | PAN-1824 | S | high | ok |  |  | ci-workflows (0.50) | Fix flaky main CI: fake timers + @slow exclusion for real-timer test family |
| 190 | PAN-2932 | S | high | ok |  | PAN-2337 | agent-liveness (0.50), reload-deploy (0.50) | intermittent dashboard boot wedge between Cloister start and ReadModel bootstrap leaves :3011 unbound (Bad Gateway) after pan reload |
| 191 | PAN-6572 | S | high | ok |  |  | pipeline-state (0.50) | Pipeline membership rejects projects with only issue_prefixes (Missing issue_prefix), so Linear-routed projects never join the pipeline. |
| 192 | PAN-5810 | M | high | needs-refinement |  |  | workspace-docker (0.50) | Containerized dashboards still trust every peer on attached networks; needs a decision among 3 options before work. |
| 193 | PAN-2337 | XS | critical | ok |  |  | reload-deploy (0.50), terminal-delivery (0.50) | Reload/build atomicity: an in-place `npm run build` under a live dashboard breaks new PTY-supervisor spawns until restart |
| 194 | PAN-6026 | S | medium | ok |  |  | conversation-runtime (0.50) | Create summary fork and Hand off stay on the original conversation, so follow-ups typed during a slow fork land in the wrong one. |
| 195 | PAN-6293 | XS | medium | ok |  |  | mcp-surface (0.50) | Read ChatGPT's /mcp refusal entry on a live connect; close if it is the version probe, else fix per spec. |
| 196 | PAN-7221 | S | medium | needs-refinement |  |  | xbrief-planning (0.50), xbrief-viewer (0.80) | The plan viewer's inspection policy does nothing, and changing it edits the finalized spec. Decide: remove it, or make it work. |
| 197 | PAN-6384 | XS | medium | ok |  |  |  | Follow-up to merged PAN-6382: measure PRD document-variant open latency (NFR-1) in a browser; lower the limit if 5 s is missed. |
| 198 | PAN-2957 | XS | high | ok |  | PAN-2337 | reload-deploy (0.50) | npm run build intermittently produces stale frontend bundles |
| 199 | PAN-2758 | S | critical | needs-refinement |  |  | agent-liveness (0.50) | Provider capacity error silently zombies a spawned agent: willRetry=false, turn reported completed, state stays status=running forever |
| 200 | PAN-2817 | M | high | needs-refinement |  |  | composer-chat (0.50), review-pipeline (0.50), workspace-docker (0.50) | Idle-at-prompt work/review agents are never redriven: gpt-5.6-sol sessions stop at the composer mid-task and sit for hours |
| 201 | PAN-5943 | S | high | ok |  |  | remote-fly (0.50) | Sprites exec puts base64 credentials in the WebSocket URL, now on main; move secrets to exec stdin. Needs live stdin-frame check. |
| 202 | PAN-6103 | S | high | ok |  |  | costs (0.50) | deduplicateEvents can drop cost lines (malformed/partial, no fsync, rename-window appends); simplest fix deletes the unused route. |
| 203 | PAN-5936 | S | high | ok |  |  | merge-door (0.50), review-pipeline (0.50) | Hardening follow-up to PAN-5814: swap the review-free .pan/ blocklist for an allowlist in the merge door and pre-sync writer. |
| 204 | PAN-4269 | M | high | ok |  |  | conversation-runtime (0.50), desktop-app (0.50), memory (0.50) | macOS conversations hang on 'Working…'/'waiting for transcript'; governor ruled out, root cause unknown (delivery or transcript find). |
| 205 | PAN-3811 | M | high | ok |  |  | swarm-strike (0.50) | The PAN-3809 emergency strike prunes BuildKit unconditionally; inventory, bounded reclaim door and retention floor are still missing |
| 206 | PAN-2179 | S | high | needs-refinement |  |  | agent-liveness (0.50) | relaunch can leave a zombie agent |
| 207 | PAN-2169 | S | high | needs-refinement |  |  | acp-harness (0.50), agent-liveness (0.50) | kimi agent silently frozen at 100% ctx (no thrown overflow error) not caught by CONTEXT_OVERFLOW_PATTERNS |
| 208 | PAN-3697 | XS | high | ok |  |  | reload-deploy (0.50) | Deployed dashboard PATH omits Bun, so verification workers hit 'bun: not found' before the required install gate. |
| 209 | PAN-3633 | S | high | ok |  |  | swarm-strike (0.50) | Strike workspaces spawn without @types, so the contract's own typecheck gate fails and agents abort reporting a false red main. |
| 210 | PAN-8509 | M | medium | ok |  |  | mobile-app (0.80), needs-you (0.80) | Phone: about seven kinds of Needs-you items only say do it on the desktop. Give them buttons, without more rights for the phone. |
| 211 | PAN-8507 | M | medium | ok |  |  |  | Linear: search and the lists for all, backlog and canceled also load tickets outside the current cycle, only when asked. |
| 212 | PAN-8508 | M | medium | ok |  |  | browser-host (0.90) | Browser: Always allow for this site when a page opens another app, for one profile, origin and scheme, with a place to undo it. |
| 213 | PAN-8520 | M | medium | ok |  |  | connect-integrations (0.40), mcp-surface (0.50), needs-you (0.60) | Remove the Channels permission dialog, its routes and its list. PAN-8474, which removed the bridge that fed them, is merged. |
| 214 | PAN-1618 | S | high | ok |  |  | workspace-docker (0.50) | Substrate: work-spawn docker-health gate has no autonomous recovery |
| 215 | PAN-3916 | M | high | ok |  |  | conversation-runtime (0.50), terminal-delivery (0.50) | Session pointers go stale after rollover + crash recovery; issue view and pan tell confirmation track a dead transcript |
| 216 | PAN-3900 | S | high | ok |  |  | workspace-docker (0.50) | Docker bridge pool exhausted by orphaned workspace networks. PAN-8174 is merged: check what is left, then plan. |
| 217 | PAN-3793 | S | high | ok |  |  | post-merge-closeout (0.50) | resolveIssuePullRequestRef probes only feature/ and strike/ names, so close-out cannot find a merged PR on a descriptive branch |
| 218 | PAN-2333 | M | high | ok |  |  | agent-liveness (0.50), codex-runtime (0.50), plan-usage (0.50) | feat: handle codex weekly-quota exhaustion gracefully |
| 219 | PAN-5705 | S | high | ok |  |  | review-pipeline (0.50) | AI status review passes its prompt via exec input, which async exec ignores; every review waits 120 s and falls back to the template. |
| 220 | PAN-4184 | S | high | needs-refinement |  |  | agent-liveness (0.50), reload-deploy (0.50) | --no-deacon on the host port is refused as a peer after the old server stops, so the escape hatch may leave no dashboard; fix unpicked |
| 221 | PAN-2763 | S | high | ok |  |  | workspace-docker (0.50) | Workspace node_modules is symlinked to the primary repo, breaking test resolution |
| 222 | PAN-3579 | M | high | ok |  |  |  | Workspace page Pull/Run/Open and palette activate send no CSRF token, so they 403 now; ~20 more bare-header mutations at risk. |
| 223 | PAN-4453 | XS | high | ok |  |  | codex-runtime (0.50) | runtimes/codex.ts uses homedir() not OVERDECK_HOME; isolated homes write thread ids into the real ~/.overdeck |
| 224 | PAN-2106 | S | high | ok |  |  | swarm-strike (0.50) | pan strike workspace setup leaves broken partial workspace + false 'spawned' success (git-lock race) |
| 225 | PAN-7109 | M | medium | ok | ✓ |  |  | Write-up and clickable mockup for one effort across several tickets, repos and PRs; no product code until the operator picks. |
| 226 | PAN-2680 | M | high | ok |  |  | post-merge-closeout (0.50), workspace-docker (0.50) | pan close: Docker teardown silently skips a running stack in multi-repo projects (MYN), aborting close-out |
| 227 | PAN-4419 | S | high | needs-refinement |  |  | desktop-app (0.50), session-vault (0.50) | vault resume could not start claude on native Windows. Merged PAN-8132 finds the real claude.exe: check, then close. |
| 228 | PAN-8133 | XL | medium | needs-refinement |  |  | agent-liveness (0.40), verification-gates (0.40) | Windows: a .NET and an npm project go from plan to merge. The body says to split it again. PAN-8132 is merged. |
| 229 | PAN-8134 | L | medium | ok |  |  | anywhere-account (0.70), reload-deploy (0.40) | Windows: a linked machine that is up after a restart without a sign-in to the desktop. Its blockers are closed. |
| 230 | PAN-8135 | L | medium | ok |  |  | host-memory (0.80), resources-page (0.40) | Windows: agents leave room for a program that must never stutter. The memory reader of PAN-8335 is done: can start. |
| 231 | PAN-3734 | S | high | ok |  |  | spanning-members (0.50), swarm-strike (0.50) | Completed swarm slot reuse can start a new item from a stale polyrepo branch — silent wrong-parent work. |
| 232 | PAN-3621 | M | high | ok |  |  | reload-deploy (0.50) | pan start intermittently dies resolving a chunk graph spliced across two builds — importer from primary dist, path in the live generation. |
| 233 | PAN-3555 | S | high | ok |  |  |  | pan start without --fresh silently abandoned an intact 7.5MB warm session, violating the warm-by-default contract. |
| 234 | PAN-8070 | S | medium | ok |  |  | release-tooling (0.50) | Licence list and built-in audit miss packages that Rolldown merges in (3 seen). Read the sourcemaps instead. |
| 235 | PAN-7917 | M | medium | ok |  |  | dependency-updates (0.40) | From April 2027 Apple refuses uploads not built with the iOS 27 SDK. Needs a new Xcode and disk space on the build Mac. |
| 236 | PAN-7944 | M | medium | ok |  | PAN-6335 | anywhere-account (0.60), mobile-app (0.80) | Phone sign-in, pairing and recovery of a lost connection. PAN-7943 is done; waits for the Android evidence of PAN-6335. |
| 237 | PAN-7946 | M | medium | ok |  |  | approval-gate (0.60), mobile-app (0.80) | Phone: answer agents and decide on waiting chat messages in two lists. Its base PAN-7945 is done. |
| 238 | PAN-7947 | M | medium | ok |  | PAN-7944 | mobile-app (0.70) | Phone: search, group, pin and resume conversations over all machines. After PAN-7944. |
| 239 | PAN-7961 | S | medium | needs-refinement |  |  |  | Why TestFlight builds are not visible: build 10 is ready to submit, builds 4-9 miss the export answer. Ask the owner first. |
| 240 | PAN-8434 | M | medium | ok |  |  | accessibility (0.50) | Accessibility G: with forced colors the Settings switches vanish; reduced motion does not stop spinners; one color-only dot. |
| 241 | PAN-8429 | M | medium | ok |  |  | accessibility (0.70), stage-dock (0.50) | Accessibility B: rows that are buttons hold more buttons, so a screen reader may leave the inner ones out. |
| 242 | PAN-8433 | L | medium | ok |  |  | accessibility (0.70) | Accessibility F: a third of the text ignores the larger browser font, and some buttons are under 24 px. |
| 243 | PAN-6072 | M | medium | needs-refinement |  |  | lanes (0.50), pipeline-state (0.50), xbrief-planning (0.50) | deriveState calls a live planner or planning-only commits 'working', filling Work lane and in-flight slots; contract decision needed. |
| 244 | PAN-6027 | S | medium | ok |  |  | conversation-runtime (0.50) | Handoff document records the installed package dir as the source cwd instead of the conversation's project directory. |
| 245 | PAN-3498 | S | high | ok |  |  | backlog-sequencer (0.50) | write-sequence pins in-pipeline ranks without renumbering, so the persisted sequence carries duplicate ranks and gaps. |
| 246 | PAN-3496 | XS | high | ok |  |  | review-pipeline (0.50) | A review convoy member blocked on an operator AskUserQuestion about review depth; review agents must decide and record, not ask. |
| 247 | PAN-3081 | S | high | ok |  |  |  | The agent git guard is PATH-based and an agent stripped it unprompted to get past a false block; a control the agent can remove isn't one. |
| 248 | PAN-2627 | S | high | ok |  |  | connect-integrations (0.50) | Linear poller is blind after cycle rollover |
| 249 | PAN-6348 | S | medium | needs-refinement |  |  | conversation-runtime (0.50) | PAN-7976 (merged) allows a handoff without Git. Verify, then check if a failed handoff is still neither logged nor shown. |
| 250 | PAN-2165 | XS | high | ok |  |  | post-merge-closeout (0.50), xbrief-planning (0.50) | pan close: close-issue phase reports success but leaves issue OPEN / wrong labels (remove-label aborts on absent label; no-vBRIEF trans… |
| 251 | PAN-2905 | S | high | ok |  |  |  | Dashboard steady-state CPU ~50% keeps API responses at 0.5-1.5s |
| 252 | PAN-2379 | S | high | ok |  |  | swarm-strike (0.50), verification-gates (0.50), workspace-docker (0.50) | dependency install is warn-only + 60s timeout → false verify failures against empty node_modules (blocks swarm convergence) |
| 253 | PAN-6582 | L | medium | ok |  |  |  | Burn down src/dashboard/server wall-clock waits (82 files, 202 lines) to eventually()/fake timers. After PAN-6580. |
| 254 | PAN-6583 | L | medium | ok |  |  |  | Burn down src/lib wall-clock waits (81 files, 209 lines) to eventually()/fake timers; lowers CI flake risk. After PAN-6580. |
| 255 | PAN-6584 | L | medium | ok |  |  |  | Burn down tests/ wall-clock waits (90 files, 190 lines) to eventually()/fake timers. After PAN-6580. |
| 256 | PAN-8452 | M | medium | ok |  |  | bots (0.40), costs (0.50) | Record each recurring agent run with its cost and its real outcome, not only that the prompt was delivered. |
| 257 | PAN-8453 | M | medium | ok |  | PAN-8452 | costs (0.70) | Usage: show which schedules spend money on reading old history, and compare two context policies. After PAN-8452. |
| 258 | PAN-8454 | L | medium | ok |  | PAN-8453 | conversation-runtime (0.80) | Keep one visible, searchable conversation while each run gets a fresh provider session. After PAN-8453. |
| 259 | PAN-8455 | L | medium | ok |  | PAN-8454 | conversation-runtime (0.80) | Context policies Standard, Eager, Stateless and Loop for a conversation or schedule, with notes. After PAN-8454. |
| 260 | PAN-8456 | M | medium | ok |  | PAN-8455 | composer-chat (0.40), conversation-list (0.50) | Show the context mode and a preview of the next run in the header, row menu and schedule editor. After PAN-8455. |
| 261 | PAN-8457 | L | medium | ok |  | PAN-8456 | bots (0.50), flywheel (0.50) | Managed context: a supervisor starts with what changed since its last run, in at most 8 KiB. After PAN-8456. |
| 262 | PAN-8458 | L | medium | ok |  | PAN-8457 | bots (0.50), flywheel (0.70) | Wake a supervisor only when something changed or is due; an unchanged check costs no model call. After PAN-8457. |
| 263 | PAN-7973 | M | medium | ok |  |  |  | Lint for JavaScript catches that cannot work inside Effect generators, and finish the audit. PAN-4551 is merged. |
| 264 | PAN-7971 | M | medium | ok |  |  |  | Ten nested Effect runs lose the cancellation and context of their parent. PAN-4551 is merged: can start. |
| 265 | PAN-8097 | S | medium | ok |  |  | acp-harness (0.90) | ACP: a frame over 16 MiB or with invalid UTF-8 ends the session without a clear reason. PAN-4551 is merged. |
| 266 | PAN-4302 | M | high | ok |  |  | github-api (0.50) | ~19 files exec gh directly, bypassing runGh: spend is unattributed and keeps hitting GitHub during quota pause. Follow-up to PAN-4291 |
| 267 | PAN-2080 | M | high | needs-refinement |  | PAN-2079 | tts-voice (0.50) | External transports (email/Slack/push/TTS) still plausible; its stated dependency on the PAN-2079 Inbox spine is undercut by boot… |
| 268 | PAN-6588 | M | medium | ok |  |  | ci-workflows (0.50) | Triage tests the CI headroom reporter flags at ratio >=0.40; waits for PAN-6580 merge plus ten main CI runs of data. |
| 269 | PAN-1436 | S | high | ok |  |  | agent-liveness (0.50) | PAN-1419 follow-up: stale stopped-agent zombies still pollute dashboard list |
| 270 | PAN-3535 | S | high | ok |  |  | reload-deploy (0.50) | The drain/resume hold is re-derived from the caller's env each boot, so any restart from a clean shell silently drops it. |
| 271 | PAN-6589 | S | medium | ok |  |  | ci-workflows (0.50) | Decide CI shard maxWorkers and tmpfs temp dirs from PSI data; waits for PAN-6580 merge plus ten main CI runs. |
| 272 | PAN-6585 | M | medium | ok |  |  |  | Replace wall-clock budgets in 4 browser e2e/playwright specs (60 lines) or mark them wall-clock-ok. After PAN-6580. |
| 273 | PAN-3325 | S | high | ok |  |  | workspace-docker (0.50) | A fresh workspace ships an empty-but-present node_modules, so tooling silently resolves the parent repo's deps and gates go false-green. |
| 274 | PAN-3270 | S | high | ok |  |  | workspace-docker (0.50) | New workspaces arrive with empty node_modules and bun off the agent shell PATH, so the documented bun install remedy fails. |
| 275 | PAN-4487 | XS | high | ok |  |  | swarm-strike (0.50) | cleanAgentState whitelist drops foreman, modelSpawnKey, workspaceId on every state.json write; add fields + round-trip test |
| 276 | PAN-3257 | S | high | ok |  |  | terminal-delivery (0.50) | Crash-resume leaves a stale PTY socket and drops supervisorEnabled from state.json, so every supervisor delivery fails afterwards. |
| 277 | PAN-3129 | M | high | ok |  |  |  | No symlink/TOCTOU containment on canonical writes under agent-controlled paths; a planted symlink redirects a server-side write. |
| 278 | PAN-4349 | S | high | ok |  |  | github-api (0.50) | Agent-side GitHub reads prefer REST over GraphQL gh --json until PAN-4302 meters callers; protects the hourly quota |
| 279 | PAN-3062 | M | high | ok |  |  |  | The shared primary main worktree stacks several sessions' commits, so whoever pushes next ships everyone else's unverified work. |
| 280 | PAN-3048 | XS | high | needs-refinement |  |  |  | Pipeline auto-commit lands Overdeck's own .pan/drafts PRD into product feature branches; the exclusion list is duplicated and has drifted. |
| 281 | PAN-3032 | S | high | ok |  |  | reload-deploy (0.50), workspace-docker (0.50) | Rebuild composes under overdeck-feature- while Traefik labels name myn-feature- devnet, and traefik attaches are runtime-only. |
| 282 | PAN-3902 | S | high | ok |  |  | reload-deploy (0.50), verification-gates (0.50) | Verification gates inherit OVERDECK_* env from the dashboard, so host boot state (e.g. OVERDECK_NO_RESUME) can red any branch |
| 283 | PAN-4629 | M | high | ok |  |  | github-api (0.50), setup-onboarding (0.50) | Fresh npx machine cannot pan start: no gh auth token fallback for the GitHub tracker, and registration derives the wrong issue prefix. |
| 284 | PAN-4577 | M | high | ok |  |  | memory (0.50) | Operator's facts didn't follow them to a new Mac: no importer for Claude auto-memory. PAN-3957 merged, so W9-W11 are unblocked. |
| 285 | PAN-8114 | S | medium | ok |  |  | memory (0.80) | Memory recovery at start looks at the same 100 oldest transcripts each time; all are missing, 2,397 others wait. |
| 286 | PAN-8122 | S | medium | ok |  |  | memory (0.80) | Pi and Codex memory readers stop for good at 1 MiB of records without text. |
| 287 | PAN-8128 | S | medium | ok |  |  | memory (0.80) | Pi and Codex get only three memory extractions per session, because the counter is reset by a Claude hook only. |
| 288 | PAN-8121 | S | medium | ok |  |  | memory (0.80) | A registry refresh makes the memory poller skip new transcript lines. |
| 289 | PAN-8120 | S | medium | ok |  |  | memory (0.80) | Memory recovery reads Codex files as Pi and writes the wrong role and issue. |
| 290 | PAN-8137 | S | medium | ok |  |  | memory (0.80) | Memory of review sessions is stored as a conversation without its issue. Related to the folder names of PAN-8112. |
| 291 | PAN-8136 | S | medium | ok |  |  | agent-hooks (0.30), memory (0.60) | Task notices are ranked like questions: 1,153 of 2,734 memory answers went to them. |
| 292 | PAN-8110 | M | medium | ok |  |  |  | Owner asked: does memory as a whole do its job? A conversation reviews it; 24 defects are filed, the main answer is open. |
| 293 | PAN-8124 | S | medium | ok |  |  | mcp-surface (0.60), memory (0.40) | MCP memory_search promises results of your project but searches all projects when the folder is not registered. |
| 294 | PAN-8127 | S | medium | ok |  |  | memory (0.60) | Memory search with a tag finds nothing at limit 1, because tags are checked after the list is cut. |
| 295 | PAN-3307 | XS | high | ok |  |  |  | commitlint scope-enum lists 11 scopes, 14 real ones are missing, and it still names the removed beads scope — trains everyone to ignore it. |
| 296 | PAN-2642 | XL | high | ok | ✓ |  |  | Cost strategy: waste detection over budget policing |
| 297 | PAN-1868 | XS | high | ok |  |  | costs (0.50) | Cost-bleed circuit breaker: progress-aware, always-on guard against runaway agent spend |
| 298 | PAN-4847 | S | high | ok |  |  | review-pipeline (0.50) | Remote reap silently skips review request when a background writer dirties a tracked file; pipeline stalls at PR-open. |
| 299 | PAN-1042 | S | high | ok |  |  | costs (0.50) | cost_events retention: 14 months of granular rows accumulating with ad-hoc partial deletions |
| 300 | PAN-4844 | S | medium | ok |  |  | costs (0.50) | Claude Code parser prices glm-*/qwen3* as Sonnet 4, ohmypi prices DashScope at $0; route both to custom rows. |
| 301 | PAN-3775 | S | high | ok |  |  |  | makeDbLive opens overdeck.db unmigrated; zero-table db poisons a vitest worker home and breaks later read-only audits. |
| 302 | PAN-3652 | XS | high | ok |  |  | ci-workflows (0.50) | No workflow_dispatch on ci.yml / state-plane-branches.yml, so an unverified main tip can never be verified and DoD row 6 blocks close-out. |
| 303 | PAN-3463 | S | high | ok |  |  | agent-liveness (0.50), swarm-strike (0.50) | A legitimate empty-diff slot outcome can never pass item verify, so the slot wedges and blocks dispatch of remaining items forever. |
| 304 | PAN-3460 | S | high | ok |  |  | swarm-strike (0.50), verification-gates (0.50) | Per-item verify_commands that run the whole root suite make slot merge gates load-fragile and hold a patrol in flight for ~17 minutes. |
| 305 | PAN-3454 | M | high | ok |  |  | agent-hooks (0.50), costs (0.50), review-pipeline (0.50) | Cost hook rescans fork-copied parent history from byte 0 under the reviewer's id — fabricated cache-miss warnings and double-billed spend. |
| 306 | PAN-3306 | S | high | ok |  |  | swarm-strike (0.50) | Three layers disagree on how a strike rebases: the prompt instructs it, the launcher guard blocks it, sync-main resolves the wrong worktree. |
| 307 | PAN-3297 | S | high | ok |  |  | agent-liveness (0.50), reload-deploy (0.50), terminal-delivery (0.50) | After a dashboard restart, delivery calls a healthy agent a zombie while resume calls it healthy; both classifiers can't be right. |
| 308 | PAN-3274 | S | high | needs-refinement |  |  | agent-liveness (0.50), review-pipeline (0.50) | A test-role agent spawned and never ran a turn, holding an approved CI-green issue out of the merge gate behind a stale failed verdict. |
| 309 | PAN-5488 | S | high | ok |  |  | xbrief-planning (0.50) | Plan dialog header Stop completes planning while footer Stop aborts to Todo; same label, opposite outcomes. |
| 310 | PAN-5544 | S | high | ok |  |  | flywheel (0.50) | Flywheel author/assignee rail hardcodes login eltmon in skill, role and vision; non-maintainer installs skip or ungate issues. |
| 311 | PAN-5548 | XS | high | ok |  |  | flywheel (0.50) | CodeRabbit follow-up issues hard-code assignee eltmon; other operators' Flywheel gate never passes them. Sibling of PAN-5544. |
| 312 | PAN-4342 | M | medium | ok |  |  | deft-sageox (0.50), lanes (0.50), review-pipeline (0.50) | Re-review rounds resume every lane on its own round-1 findings; give each round one fresh critic lane (Deft method) |
| 313 | PAN-3174 | S | high | ok |  |  | spanning-members (0.50), workspace-docker (0.50) | Polyrepo UAT stacks 504: Traefik labels carry the old myn- prefix, Traefik isn't on the overdeck-* devnet, and the fe port is wrong. |
| 314 | PAN-5674 | S | medium | ok |  |  | composer-chat (0.50) | Chat renderer skips inlineCode, so backtick file paths never become chips; link inline code whose whole text is an existing path. |
| 315 | PAN-7470 | XS | medium | ok |  |  | memory (0.30) | A broken budget-state.json turned docs excerpts off on one machine since July, without a word. Write by rename; read a broken file as empty. |
| 316 | PAN-6268 | M | medium | ok |  |  |  | 10 Major CodeRabbit findings on merged PAN-6041 P5 annotations: notes lost on Stop/Resume or scheduled sends, Send hijacks Enter. |
| 317 | PAN-6547 | M | medium | ok |  |  | anywhere-account (0.50) | 15 CodeRabbit findings (6 Major) on merged PAN-6149 Linear replies: questions lost on failed delivery, wrong model, relay settlement. |
| 318 | PAN-7692 | S | medium | ok |  |  | bots (0.80), connect-integrations (0.80) | 6 CodeRabbit findings on merged PAN-6601 PR #7688; 3 Major: finished answers lost to a timeout, old end states taken as new. |
| 319 | PAN-7994 | S | medium | ok |  |  | memory (0.80) | 7 CodeRabbit findings on merged PAN-7923 PR #7992; 2 Major: secrets in a cited address can be stored or shown in an error. |
| 320 | PAN-7764 | S | medium | ok |  |  | backlog-sequencer (0.70), github-api (0.60), project-refresh (0.80) | 5 CodeRabbit findings on merged PAN-7682 PR #7757; 2 Major: stale issue views after a read, a partial ticket read holds for 4 hours. |
| 321 | PAN-7732 | M | medium | ok |  |  | flywheel (0.80), needs-you (0.80) | 12 CodeRabbit findings on merged PAN-7710 PR #7723; 1 Major: turn-end state is not restored in the runtime mirror. |
| 322 | PAN-7901 | S | medium | ok |  |  | xbrief-planning (0.80) | 7 CodeRabbit findings on merged PAN-7863 PR #7893; 1 Major: behaviors are lost when critic IDs collide. |
| 323 | PAN-7854 | M | medium | ok |  |  | skills (0.90) | 9 CodeRabbit findings on merged PAN-7837 PR #7849; 2 Major: wrong workspace folder for an issue, wrong skill snapshot loaded. |
| 324 | PAN-7752 | S | medium | ok |  |  | github-api (0.70), needs-you (0.80) | 5 CodeRabbit findings on merged PAN-7746 PR #7750; 1 Major: damaged Git metadata is taken as "no remote", which hides a fault. |
| 325 | PAN-6184 | M | medium | ok |  |  |  | 10 minor CodeRabbit findings on merged PAN-6174 PR #6183; failed bulk pane read reports live agents exited, git errors fail agent list. |
| 326 | PAN-6355 | S | medium | ok |  |  | agent-liveness (0.50), anywhere-account (0.50) | 4 minor CodeRabbit findings on the account-switch banner: a failed liveness or sign-in read can clear failures or drop queued moves. |
| 327 | PAN-6411 | M | medium | ok |  |  | skills (0.50) | 17 CodeRabbit findings (6 Major) on merged PAN-6390 wiki skill: secret redaction gaps across chunks and raw/ copies, scaffold overwrite. |
| 328 | PAN-7168 | S | medium | ok |  |  | conversation-runtime (0.80) | 5 CodeRabbit findings on merged PAN-7155; 2 Major: reader cache budget misses unmatched bodies, empty window has no paging cursor. |
| 329 | PAN-6641 | S | medium | ok |  |  | conversation-runtime (0.50) | Memory compression, session metadata and enrichment readers still count api-request-blob copies of past turns; skip them. |
| 330 | PAN-8117 | S | medium | ok |  |  | memory (0.80) | Memory health counts one extraction twice and can hide a failed rollup. |
| 331 | PAN-8126 | XS | medium | ok |  |  | memory (0.60) | Memory doctor calls a workspace healthy that was never measured. |
| 332 | PAN-8125 | XS | medium | ok |  |  | memory (0.60) | Memory doctor fails a project because an agent of another project runs. |
| 333 | PAN-8139 | S | medium | ok |  |  | memory (0.80) | Memory records lose the Git branch, although the transcript has it. |
| 334 | PAN-8142 | S | medium | ok |  |  | memory (0.60) | Prompt ranking drops two-letter words, so a memory fact with the ID or tag PR or CI is never found by it. |
| 335 | PAN-8524 | S | medium | ok |  |  | local-models (0.70), mcp-surface (0.50) | 10 Minor CodeRabbit findings on merged PAN-8471 PR #8512: turning Public MCP off can end with it still on; Funnel rollback. |
| 336 | PAN-6175 | S | medium | ok |  |  |  | 9 CodeRabbit findings on merged PAN-6151 PR #6167; 1 Major: a failed checkpoint batch diff makes every retained turn look unchanged. |
| 337 | PAN-7888 | S | medium | ok |  |  | review-pipeline (0.80) | 4 CodeRabbit findings on merged PAN-7867 PR #7883; 1 Major: metadata collection before the route record has no limit. |
| 338 | PAN-6234 | S | medium | ok |  |  |  | CodeRabbit follow-up for merged PAN-6219 (PR #6229): 5 Minor findings in the browser dashboard hand-off; fix or close each. |
| 339 | PAN-7908 | S | medium | ok |  |  | costs (0.80) | 6 Minor CodeRabbit findings on merged PAN-7899 PR #7906: cost backfill counts, unpriced events, a missing --write in the text. |
| 340 | PAN-8470 | S | medium | ok |  |  | bots (0.70), conversation-runtime (0.40) | 7 Minor CodeRabbit findings on merged PAN-8422 PR #8449: a deleted bot chat can be resumed or written again by a race. |
| 341 | PAN-7756 | S | medium | ok |  |  | github-api (0.80) | 5 Minor CodeRabbit findings on merged PAN-7749 PR #7754: head compare and ticket lookup, a late read can overwrite a newer row. |
| 342 | PAN-8500 | S | medium | ok |  |  | bots (0.30), connect-integrations (0.70) | 3 Minor CodeRabbit findings on merged PAN-8485 PR #8492: start signs can be lost or stay after a failed launch; one weak test. |
| 343 | PAN-8559 | XS | medium | ok |  |  | e2e-specs (0.30), terminal-delivery (0.40) | 2 Minor CodeRabbit findings on merged PAN-8540 PR #8553: a late turn start can replace a newer stop; a test hides its log. |
| 344 | PAN-6274 | M | medium | ok |  |  | skills (0.50) | 18 Minor CodeRabbit findings on merged PAN-6239 Skills panel (PR #6273): issue-scope writes, ownership check, stale skill state. |
| 345 | PAN-6089 | S | medium | needs-refinement |  |  | workspace-docker (0.50) | 4 minor CodeRabbit findings on merged PR #6085; items 1 and 2 overlap PAN-6088 (slot reset race, Docker-read docs). Dedupe first. |
| 346 | PAN-6277 | S | medium | ok |  |  | browser-host (0.50), stage-dock (0.50) | 10 Minor CodeRabbit findings on merged PAN-6049 DevTools dock (PR #6275): Design Mode key capture, stale caches, Inspect expiry. |
| 347 | PAN-4365 | S | medium | ok |  |  | flywheel (0.50), model-catalog (0.50) | Stale defaults: workhorses.expensive is Opus 4.8 and the flywheel role is a literal that ignores the slot; evals now unblocked |
| 348 | PAN-5922 | M | medium | ok |  |  | resources-page (0.50) | Disk vital and Needs-you alert share 85%/95% thresholds and the Disk breakdown as one measurer; alert missed a 98%-full disk. |
| 349 | PAN-5897 | M | medium | ok |  |  | resources-page (0.50) | Resources Capacity strip: five tiles, 'unavailable' not 0, spawn gate 'N more agents'; fixes gate never showing SOFT/BLOCKED. |
| 350 | PAN-6180 | S | medium | ok |  |  | composer-chat (0.50), workspace-docker (0.50) | 3 CodeRabbit findings on merged PAN-6168 PR #6179; 1 Major: Home composer card can misplace slash and mention menus. |
| 351 | PAN-6376 | S | medium | ok |  |  | bots (0.50) | Bots page and Connect a bot show 'Grok through the xAI API' as a run-now option; both blockers (PAN-6367, PAN-6365) merged. |
| 352 | PAN-8298 | M | medium | ok |  |  | agent-isolation (0.50), bots (0.70) | Managed bots answer in a chat only with Claude Code. Prove the limits for Codex and pi; first say so in the bot form. |
| 353 | PAN-3508 | S | high | ok |  |  | reload-deploy (0.50) | pan reload deletes the generation the global pan link points at, so the CLI vanishes mid-deploy for anyone invoking from elsewhere. |
| 354 | PAN-3303 | S | high | ok |  |  | project-home (0.50) | An empty registered-projects 200 is treated as authoritative, latching Command Deck at 'Unknown project' until a manual page reload. |
| 355 | PAN-4364 | S | medium | ok |  |  | model-catalog (0.50) | GPT-6 catalog: gpt-6-sol misclassed frontier and OpenAI tierModels still remap to GPT-5.6; prerequisites have closed |
| 356 | PAN-3196 | S | high | ok |  |  | post-merge-closeout (0.50), workspace-docker (0.50) | Root-owned container residue makes close-out die on EACCES after passing every DoD row; same family as PAN-3570. |
| 357 | PAN-3186 | XS | high | ok |  |  | pipeline-state (0.50) | One configured non-git member (auricle/infra) blanks pipeline membership for the whole project the resolver claims it can answer. |
| 358 | PAN-6377 | S | medium | ok |  |  | bots (0.50) | Live bot-task checks (scheduled runs, large file fetch, Grok Bot posts a video) on the operator's screen; PAN-6366 merged. |
| 359 | PAN-8459 | M | medium | ok |  |  | mcp-surface (0.70) | Connect T3 Code to Overdeck through scoped MCP tools, read-only at first, and prove it on a pinned T3 version. |
| 360 | PAN-8460 | L | medium | ok |  | PAN-8457, PAN-8459 | mcp-surface (0.40) | A T3 Code mod: turn a request in a thread into tracked work and follow it there. After PAN-8459 and PAN-8457. |
| 361 | PAN-8461 | L | medium | ok |  | PAN-8456 | mcp-surface (0.40) | A versioned, declarative extension system for mods with explicit grants and no foreign code. After PAN-8456. |
| 362 | PAN-8462 | L | low | ok |  | PAN-8461 | skills (0.30) | A Mods catalog in Settings with permission review, updates and rollback. After PAN-8461. |
| 363 | PAN-8463 | M | low | ok |  | PAN-8462 |  | Paste an Agent-Native mod link and read what fits Overdeck and what is missing, without running code. After PAN-8462. |
| 364 | PAN-8464 | XL | low | ok |  | PAN-8458, PAN-8460, PAN-8463 | agent-isolation (0.30) | Preview an adapted mod in a sandbox, then keep or discard it. Last step, after PAN-8463, PAN-8458 and PAN-8460. |
| 365 | PAN-5517 | M | medium | ok |  |  | terminal-delivery (0.50) | Tiered Execution settings save supervisor, call-out and replay options nothing acts on; PlanCard toggle hits a route deleted in PAN-3917. |
| 366 | PAN-3179 | M | high | ok |  |  | merge-door (0.50) | A UAT promote is complete at merge time with no production-reach check, so members read shipped while prod serves the old build. |
| 367 | PAN-3130 | S | high | ok |  |  |  | Identifier-joined write paths have no containment assertion, so a crafted issue or agent id could redirect a canonical write. |
| 368 | PAN-3047 | XS | high | ok |  |  | post-merge-closeout (0.50), swarm-strike (0.50) | Strike-branch teardown uses --is-ancestor, which cannot see a squash merge, so all 96 strike/* branches survive as residue. |
| 369 | PAN-3046 | XS | high | ok |  |  | conversation-runtime (0.50) | pan exits with ERR_UNHANDLED_REJECTION when the PostHog shutdown flush times out, so callers read a successful merge handoff as failure. |
| 370 | PAN-1711 | S | high | ok |  |  |  | Dashboard event-loop stalls under load force watchdog restarts; the root cause behind the PAN-3522 churn and the 0.5-1.5s API latencies. |
| 371 | PAN-7097 | M | medium | ok |  |  | merge-door (0.80), post-merge-closeout (0.50) | Merge door refuses PRs reviewed from external worktrees; merge via the forge only. The branch record it needs landed in PAN-7003. |
| 372 | PAN-3667 | M | high | ok |  |  | agent-liveness (0.50), cliproxy (0.50), model-catalog (0.50) | CLIProxy has no cross-family remap, so every Anthropic-pinned subagent dies at spawn in a proxied session; stopgap is hand-written. |
| 373 | PAN-5435 | M | medium | ok |  |  | agent-hooks (0.50) | React Compiler burn-down for app shell, pages, hooks, lib: 67 skips, 100 memo sites. Do first; hooks feed all groups. Unblocked. |
| 374 | PAN-5532 | S | medium | ok |  |  | conversation-list (0.50) | Six dashboard UI bugs where text or filters disagree with code: Experimental copy, Cycle filter, No PR chip, Merging label, palette. |
| 375 | PAN-6019 | S | medium | ok |  |  | composer-chat (0.50), workspace-docker (0.50) | Sonner Toaster ignores dashboard theme and permission toasts cover the composer and fire for the on-screen conversation. |
| 376 | PAN-5551 | S | medium | ok |  |  | agent-liveness (0.50), flywheel (0.50) | Emergency stop writes a flywheel pause nothing reads and its toast names a missing control; no CLI clears the Deacon freeze. |
| 377 | PAN-5555 | S | medium | ok |  |  | spanning-members (0.50) | add-repo parses repo-groups.yaml by regex: block lists and hyphenated groups fail; auto-detect needs workspaces_dir. |
| 378 | PAN-4575 | S | high | ok |  |  | acp-harness (0.50) | Kimi ACP cancel is sent with id:"" and rejected, so interrupts never stop Kimi; late chunks land after turn_completed. Unblocked. |
| 379 | PAN-5552 | S | medium | ok |  |  |  | pan docs disable/enable: default session scope does nothing and project scope acts global; DOCS-RAG.md names wrong keys. |
| 380 | PAN-7859 | L | medium | ok |  |  | tts-voice (0.90) | Talk 1/4: local voice engine with check, download and removal. First step, the trial, needs an operator yes (heat, 21 GB). |
| 381 | PAN-7860 | L | medium | ok |  | PAN-7859 | composer-chat (0.60), tts-voice (0.90) | Talk 2/4: talk with the agent in a conversation, docked above the message box. Waits for the engine PAN-7859. |
| 382 | PAN-7861 | M | low | ok |  | PAN-7860 | anywhere-account (0.50), tts-voice (0.80) | Talk 3/4: talk from the phone or through a linked computer that can run Haru. Waits for PAN-7860. |
| 383 | PAN-7862 | M | low | ok |  | PAN-7860 | tts-voice (0.90) | Talk 4/4: designed voices or your own clip, with a consent tick the server checks. Waits for PAN-7860. |
| 384 | PAN-5553 | M | medium | ok |  |  |  | pan artifacts share is a stub, printed /s/ wrapper URL has no route, and the briefing names an invalid command. |
| 385 | PAN-5116 | S | high | ok |  |  | acp-harness (0.50), reload-deploy (0.50) | restart-all closes the pane but the launcher ignores SIGHUP, so the old ACP host and agent child keep running; stop runtime first. |
| 386 | PAN-5549 | XS | medium | ok |  |  |  | pan restore never restores the agents folder that pan sync backs up; backups list it but restore skips it. |
| 387 | PAN-6021 | S | medium | ok |  |  | review-pipeline (0.50) | Re-review follow-ups to PAN-6014 inline permission cards: wrapped commands, no-description prompts, trailing ellipsis, dismiss key. |
| 388 | PAN-3510 | S | high | ok |  |  | workspace-docker (0.50) | Agent stop leaves detached docker-run test containers alive for hours, contending with other agents' quality gates. |
| 389 | PAN-4616 | S | medium | ok |  |  | github-api (0.50), merge-door (0.50) | After PAN-4614 lands, check whether GitHub mergeable honors merge=union; if not, plan a merge-gate fallback |
| 390 | PAN-4747 | S | high | ok |  |  | reload-deploy (0.50) | Two pan reloads built into the same generation slot 12s apart; restart lock taken over early, first build died on TS6053. |
| 391 | PAN-3355 | XS | high | ok |  |  | agent-liveness (0.50), terminal-delivery (0.50) | sessionExists collapses 'no such session' and 'could not ask' into false, so callers read not-running when liveness is unknown. |
| 392 | PAN-4348 | S | medium | ok |  |  | xbrief-planning (0.50) | Verification emits warn-first evidence of changed files outside every item's files_scope, so scope creep is visible |
| 393 | PAN-3218 | S | high | ok |  |  |  | No release-drift signal: an install-breaking fix sat merged and unpublished for ~9 hours with nothing surfacing it. |
| 394 | PAN-6429 | S | high | ok |  |  | release-tooling (0.60) | release.yml publishes packages serially; npm review holds stack past the 45-min wait, so v0.96.1 needed a manual rerun. |
| 395 | PAN-3210 | XS | high | ok |  |  | post-merge-closeout (0.50), workspace-docker (0.50) | Close-out teardown scopes by compose project while the guard scopes by working_dir, so an unprefixed dead init container blocks it. |
| 396 | PAN-5848 | XL | medium | ok | ✓ |  |  | Epic: Resources page overhaul. Layout approved (PAN-5857); linked machines: local page plus strip, no switcher. Container only. |
| 397 | PAN-3108 | XS | high | ok |  |  | costs (0.50) | dashboard.log reached 867MB with no rotation — disk cost and un-greppable incident logs exactly when they're needed. |
| 398 | PAN-3094 | XS | high | ok |  |  |  | pan done's merge fallback still force-pushes a fast-forwardable branch, so a rejected push leaves completion half-done. |
| 399 | PAN-3012 | M | high | ok |  |  | conversation-runtime (0.50) | Archiving preserves the pointer, not the data: harnesses delete session JSONL on their own schedule and the conversation is unrecoverable. |
| 400 | PAN-3627 | XS | high | ok |  |  | backlog-sequencer (0.50), connect-integrations (0.50) | backlog-auto-trigger throws on a legitimately empty manifest, so a plain npx @overdeck/core in a non-project dir prints a stack trace. |
| 401 | PAN-4346 | S | medium | ok |  |  |  | Byte ratchet on the always-loaded rules bundle (40 KB, no ceiling); seeded at current size, growth forbidden |
| 402 | PAN-3235 | S | high | ok |  |  | terminal-delivery (0.50) | Render and answer agent pane-choice menus on the decision card; PAN-3228 shipped the core and CLI, the dashboard UX remains. |
| 403 | PAN-4203 | L | high | ok |  |  | conversation-runtime (0.50), xbrief-planning (0.50) | Operator-requested pan replan + right-click Replan: API-archive stale branch, verify, reset, comment, auto-replan from main. |
| 404 | PAN-3789 | L | medium | needs-refinement |  |  | mcp-surface (0.50) | MCP servers configured in standalone Codex never reach Overdeck conversations; no setup, auth or lifecycle story across harnesses |
| 405 | PAN-3175 | M | high | ok |  |  | merge-door (0.50) | Merge-train ordering derives conflicts from file overlap alone, so semantically dependent members batch in any order and break the schema. |
| 406 | PAN-6075 | M | medium | ok |  |  | gitlab-forge (0.50), merge-door (0.50) | Single-repo GitLab MRs auto-merge only with a server-recorded approval at the reviewed head; split from PAN-6070. |
| 407 | PAN-3332 | S | high | ok |  |  |  | A detached slash-command spawn died in 150ms while the UI kept saying 'running in the background'; the activity must own its outcome. |
| 408 | PAN-4426 | M | medium | ok |  |  | deft-sageox (0.50) | Dashboard controls for Deft Directive detection and managed mode over the PAN-3943 library; blocker has closed |
| 409 | PAN-4345 | XS | medium | ok |  |  |  | Terse gate-integrity rule (fix the work, never the gate) plus a Rule Authority note in rule authoring |
| 410 | PAN-3013 | XS | high | ok |  |  | agent-hooks (0.50), mcp-surface (0.50) | Role-spawn wrote 26 session-scoped hook paths into the durable ~/.claude/settings.json; they fail on every Linear tool call forever. |
| 411 | PAN-4530 | XS | medium | ok |  |  | flywheel (0.50), skills (0.50) | Flywheel skill: define 'pipeline clear', go idle with conversation open, and never stop on a stuck pipeline |
| 412 | PAN-3533 | L | high | ok |  |  | agent-isolation (0.50) | No per-project resource partitioning, so one project's docker stacks and installs starve another project's pipeline and the dashboard. |
| 413 | PAN-3107 | S | high | ok |  |  | host-memory (0.60) | OOM spikes are unattributable after the fact; productize the machine-local memory-attribution census stopgap. |
| 414 | PAN-4512 | M | medium | needs-refinement |  |  | connect-integrations (0.50) | Tier escalation config is shown but nothing fires it since the Cut; choose a trigger, persist tierOverrides, re-dispatch |
| 415 | PAN-4510 | S | medium | ok |  |  | stage-dock (0.50) | Show effort on issue-view agent rows, conversation rows and Agents-page conversation entries; split from closed PAN-4259 |
| 416 | PAN-2190 | L | high | ok |  |  | stage-dock (0.50), workspace-docker (0.50) | Decompose routes/workspaces/merge-ops.ts (1,925 lines) |
| 417 | PAN-2233 | L | high | ok |  |  | merge-door (0.50), workspace-docker (0.50) | decompose merge-agent.ts (1,414 lines) into focused modules |
| 418 | PAN-2186 | S | high | ok |  |  | flywheel (0.50), post-merge-closeout (0.50), review-pipeline (0.50) | Rescoped: after a merge the pending auto-merge row must clear and tracker labels must match the merged PR. Label-retry half is PAN-3557. |
| 419 | PAN-4632 | S | medium | ok |  |  |  | Markdown chip 'Open in File Manager' xdg-opens the file in its MIME app and sticks as the left-click default; drop it, repair stored pref. |
| 420 | PAN-2242 | S | high | ok |  |  | xbrief-planning (0.50) | Unidentified duplicate caller fires complete-planning in pairs every ~2 minutes (perpetual loop while session survives) |
| 421 | PAN-4926 | XS | medium | ok |  |  | github-api (0.50) | pan down SIGTERMs the smee pidfile PID without verifying it is smee; a reused PID kills an unrelated process. XS guard + test. |
| 422 | PAN-2243 | S | high | ok |  |  | xbrief-planning (0.50) | pan plan finalize: CLI aborts complete-planning at 90s while the server handler legitimately finishes later (false ✖ Failed) |
| 423 | PAN-2202 | S | high | ok |  |  | xbrief-planning (0.50) | complete-planning silently skips spec promotion on a dead session's unanswered AskUserQuestion |
| 424 | PAN-2237 | S | high | ok |  |  | xbrief-planning (0.50) | pan plan done swallows vbrief quality lint details |
| 425 | PAN-4811 | M | medium | ok |  |  | lanes (0.50), remote-fly (0.50) | Lanes on a new Fly VM plus gauntlet.fly.max_vms cap; PAN-4743 landed the Fly target door, so this is now unblocked. |
| 426 | PAN-5079 | S | high | ok |  |  | xbrief-planning (0.50) | pan task claim/cancel/done write any id, so a typo leaves a stray row in the committed continue file an agent can't remove. |
| 427 | PAN-7675 | M | medium | ok |  |  | connect-integrations (0.50) | Put the Slack app into the Slack Marketplace. Parked on 2026-12-29: the submission needs the operator's yes in words. |
| 428 | PAN-5446 | S | medium | ok |  |  |  | 7 CodeRabbit findings on merged PAN-4590 sast gate; 2 Major: dirty scans not bound to tree, incomplete scans reported as scanned |
| 429 | PAN-6569 | M | medium | ok |  |  | connect-integrations (0.50) | Delegated Linear starts read the issue with the personal Linear key, so a second Linear workspace on one machine cannot start work. |
| 430 | PAN-4778 | S | medium | ok |  |  | ci-workflows (0.50), remote-fly (0.50) | Workspace-image CI never published: wrong Fly app, fly not on PATH, no FLY_API_TOKEN (operator). Fly VMs run a June image. |
| 431 | PAN-6570 | XS | medium | ok |  |  | connect-integrations (0.50) | Linear start-failure text says "delegate again", which opens no new session; point users at an @Overdeck mention instead. |
| 432 | PAN-2211 | M | high | ok |  |  | swarm-strike (0.50) | writeSwarmSlotCompletion has no production caller; pan done in a slot workspace must record it. Swarm is dormant (Cut D11). |
| 433 | PAN-570 | XS | medium | needs-refinement |  |  | costs (0.50) | PLAN badge on plan-covered costs; PAN-6056 (#6107) shipped a PLAN badge in the Usage page, so verify and likely close. |
| 434 | PAN-2210 | M | high | ok |  |  | connect-integrations (0.50), review-pipeline (0.50), swarm-strike (0.50) | Rewritten pan done has no slot handling: a slot agent takes the issue-level PR/review path. Must record slot completion only. |
| 435 | PAN-6574 | XS | medium | ok |  |  | bots (0.50), connect-integrations (0.50) | Linear integration member list returns app users (Linear bot, Overdeck app); filter app and deactivated users from the picker. |
| 436 | PAN-2754 | S | high | ok |  |  | swarm-strike (0.50) | `always` is inert |
| 437 | PAN-6638 | M | medium | ok |  |  | connect-integrations (0.50) | 8 CodeRabbit findings (2 Major) on merged Jira delegation PR #6637: unverified stop state, completion needs intermediate state. |
| 438 | PAN-7977 | L | medium | ok |  |  | anywhere-account (0.80), connect-integrations (0.80) | Move a Slack, Linear or Google Chat installation to another machine when the old one is removed, without a new approval. |
| 439 | PAN-2809 | M | high | ok |  |  | terminal-delivery (0.50), workspace-docker (0.50) | Live-terminal Playwright UAT blocked in containerized workspaces (node-pty musl/glibc mismatch + Vite/Traefik WS Origin 403) |
| 440 | PAN-6636 | M | medium | ok |  |  | bots (0.50), connect-integrations (0.50) | 8 CodeRabbit findings (1 Major) on merged Slack bot PR #6634: failed account registration leaves an active Slack install. |
| 441 | PAN-6632 | S | medium | ok |  |  | anywhere-account (0.50), connect-integrations (0.50) | Add-trigger dialog can't create Jira triggers yet; UI follow-up to PAN-6508, now merged, so it can start. Mockup first. |
| 442 | PAN-7887 | M | low | ok |  |  | approval-gate (0.40) | Phone app: Approve and Open buttons on the notification of a waiting message. The gate is merged; needs an app release. |
| 443 | PAN-7950 | M | medium | ok |  |  | mobile-app (0.70) | Phone: read long turns, step in, follow child agents. Four children build on it. Its base PAN-7945 is done. |
| 444 | PAN-7948 | M | medium | ok |  | PAN-7947 | mobile-app (0.70) | Phone: start a task with machine, project, branch, agent and model. After PAN-7947. |
| 445 | PAN-7949 | L | medium | ok |  | PAN-7948 | mobile-app (0.70) | Phone composer: photos, dictation, mentions, drafts, queue. After PAN-7948; Talk itself comes from PAN-7861. |
| 446 | PAN-7958 | L | medium | ok |  | PAN-7944, PAN-7946 | mobile-app (0.60) | Phone: notifications, widgets, live activity. After PAN-7944 and PAN-7946; its approval buttons come from PAN-7887. |
| 447 | PAN-7951 | M | medium | ok |  | PAN-7950 | mobile-app (0.60) | Phone: browse files, review changes and attach lines to a message. After PAN-7950. |
| 448 | PAN-7953 | L | medium | ok |  | PAN-7951 | mobile-app (0.60) | Phone: read checks and submit a pull request review. After PAN-7951. |
| 449 | PAN-7954 | M | medium | ok |  |  | mobile-app (0.60) | Phone: issues, pipeline progress and workflow runs from Projects. Its base PAN-7945 is done. |
| 450 | PAN-7955 | M | medium | ok |  | PAN-7950 | mobile-app (0.60) | Phone: terminal of a workspace with control keys and safe paste. After PAN-7950. |
| 451 | PAN-7952 | M | low | ok |  | PAN-7951 | mobile-app (0.60) | Phone: commit selected work and open a pull request, managed branches protected. After PAN-7951. |
| 452 | PAN-7956 | M | low | ok |  | PAN-7950 | browser-host (0.50), mobile-app (0.60) | Phone: preview a running app and return to the same conversation. After PAN-7950. |
| 453 | PAN-7957 | M | low | ok |  | PAN-7950 | mobile-app (0.60) | Phone: scheduled messages, guest access and sharing. After PAN-7950; guest messages come from PAN-7885. |
| 454 | PAN-7959 | M | low | ok |  |  | mobile-app (0.60) | Phone: usage, preferences and redacted diagnostics of a slow phone. PAN-7945 and the theme picker are done. |
| 455 | PAN-7960 | M | medium | ok |  | PAN-6335, PAN-7887, PAN-7949, PAN-7952, PAN-7953, PAN-7954, PAN-7955, PAN-7956, PAN-7957, PAN-7958, PAN-7959, PAN-7961 | mobile-app (0.50) | Check the redesigned phone flows on iOS and Android, with accessibility and reconnect. After the other children. |
| 456 | PAN-8435 | XS | low | ok |  |  | accessibility (0.30), mobile-app (0.60) | Accessibility H, phone: heading levels are skipped and the message box is 36 px high. Nobody is shut out. |
| 457 | PAN-8436 | S | medium | ok |  |  | mobile-app (0.30) | Test VoiceOver on a Mac and an iPhone. An agent cannot do it: the phone part needs a person with an iPhone. |
| 458 | PAN-7676 | M | low | ok |  |  | connect-integrations (0.40) | Put the Google Chat app into the Google Marketplace. Parked on 2026-12-29: the submission needs the operator's yes in words. |
| 459 | PAN-1766 | S | high | ok |  |  | agent-hooks (0.50), agent-liveness (0.50) | work agents hang on Claude Code settings-file protection when editing .claude/** |
| 460 | PAN-6573 | S | medium | ok |  |  | reload-deploy (0.50) | Running dashboard ignores a CLI pan account login until restart, so the machine stays out of the overdeck.ai directory. |
| 461 | PAN-6553 | M | medium | ok |  |  | conversation-runtime (0.50) | 8 unsettled CodeRabbit findings on merged budgets PR #6552 (resume/handoff ordering, budget validation). Fix or close each. |
| 462 | PAN-4853 | M | low | ok |  |  | deft-sageox (0.50) | SageOx dashboard views (session tab, context trace, project panel); blocked by PAN-4852; session-to-issue mapping is a checkpoint |
| 463 | PAN-2266 | M | high | ok |  |  |  | feat: add zcode harness and make it the default for glm-5.2 |
| 464 | PAN-1578 | M | high | ok |  |  | codex-runtime (0.50), github-api (0.50) | GitHub Copilot CLI as a first-class harness (pipeline peer to Claude Code, Pi, Codex) |
| 465 | PAN-6576 | M | medium | ok |  |  |  | Delivery-metrics follow-ups from PR #6560: capture coverage, verdict durability offline, partial 7-day totals, docs. Unblocked. |
| 466 | PAN-466 | M | high | ok |  |  | codex-runtime (0.50) | Add QwenCoder CLI as a supported runtime alongside Claude Code and Codex |
| 467 | PAN-6138 | L | low | ok |  |  | browser-host (0.50) | Browser P8c: bind certificate trust to the cert Chromium received; needs a design, CDP hides the cert before commit. |
| 468 | PAN-1311 | M | high | needs-refinement |  |  | swarm-strike (0.50) | Swarm: fast-track tier |
| 469 | PAN-4863 | S | medium | ok |  |  | reload-deploy (0.50), setup-onboarding (0.50) | Manual AC-10 check of Anywhere connect on a real systemd VPS; needs a release shipping `pan connect` and a human-provisioned VPS. |
| 470 | PAN-1246 | M | high | ok |  |  |  | Perf: projection-cached VCS driver for diff/checkpoint reads (port of t3code #2586) |
| 471 | PAN-1253 | M | high | needs-refinement |  |  | flywheel (0.50) | Flywheel: respect issue dependencies before autopicking work |
| 472 | PAN-1357 | M | high | ok |  |  | skills (0.50) | Template conversations: load curated skill bundles into a single conversation |
| 473 | PAN-1915 | M | high | ok |  |  |  | enhancement(security): API key at-rest hardening |
| 474 | PAN-3333 | M | medium | ok |  |  | model-catalog (0.50), plan-usage (0.50) | Model pickers show $/1M, useless under a subscription; show relative plan drain, reading S3's plan-capacity table. |
| 475 | PAN-8566 | M | medium | needs-refinement |  | PAN-8565 | acp-harness (0.60), costs (0.40), model-catalog (0.40) | Grok Build 2.x, left over from PAN-8565: missing costs, models of other vendors, effort levels. Several points need a decision. |
| 476 | PAN-4886 | S | medium | ok |  |  | anywhere-account (0.50), remote-fly (0.50) | Parked: live relay check on Fly. Device codes expire unapproved, so an operator must be present to approve one code. |
| 477 | PAN-1435 | XS | high | ok |  |  |  | API keys in ~/.panopticon/config.yaml stored as plaintext |
| 478 | PAN-6071 | M | medium | ok |  |  | browser-host (0.50) | Browser P8b: render profile chip menu, cert interstitial and permission prompt in the stream pane; P2, P3 and P8 have landed. |
| 479 | PAN-8160 | L | medium | ok |  |  | session-vault (0.90) | pan vault migrate copies a whole vault to another backend. Must exist before the hosted vault opens. Can start. |
| 480 | PAN-8161 | M | medium | ok |  |  | session-vault (0.90) | Hosted vault in Settings: set up, join, storage used, and why saving stopped. PAN-4297 is closed: can start. |
| 481 | PAN-8162 | M | medium | ok |  | PAN-8160, PAN-8161 | anywhere-account (0.70), session-vault (0.70) | Create the hosted vault bucket and Worker, check it live, publish the texts. After PAN-8160 and PAN-8161; needs the operator. |
| 482 | PAN-2350 | L | high | needs-refinement | ✓ |  |  | Epic rebaselined 2026-09-28; account service and share-service slice 1 built 2026-10-02. Children carry the order. |
| 483 | PAN-1217 | XS | high | ok |  |  | review-pipeline (0.50) | Requirements reviewer: classify each AC as in_pr_scope vs whole_feature_scope, only !-block in-PR-scope items |
| 484 | PAN-2079 | M | high | needs-refinement |  |  | costs (0.50), reload-deploy (0.50) | Inbox spine: boot reconciliation (producer #1) is gone; may still be worth pursuing for pending AUQ, cost alerts and other producers |
| 485 | PAN-4204 | S | medium | ok |  | PAN-4203 | xbrief-planning (0.50) | Sync-main conflict error dumps every file path; show the count, a Replan button, and Open workspace only for few conflicts. |
| 486 | PAN-1219 | M | high | needs-refinement |  |  | review-pipeline (0.50) | Promote across-cycle review state to first-class data (cycle SHA, prior findings) instead of prompt-derived |
| 487 | PAN-1451 | M | high | needs-refinement |  |  | xbrief-planning (0.50) | PAN-1124 follow-up: complete planning-on-main pivot (dropped ACs from scope drift) |
| 488 | PAN-1452 | M | high | ok |  |  | model-catalog (0.50), reload-deploy (0.50), review-pipeline (0.50) | PAN-1381 follow-up: per-reviewer restart with model override (architectural mismatch with PAN-1048) |
| 489 | PAN-1553 | M | high | ok |  |  | costs (0.50) | Investigate Claude Code Fast mode support (and fast-tier pricing) |
| 490 | PAN-1479 | M | high | ok |  |  |  | RTK: Add telemetry to measure token savings from bash output compression |
| 491 | PAN-2720 | M | high | ok |  |  | swarm-strike (0.50) | File-size ratchet counts lines, so it rewards line-packing on the god files it means to improve |
| 492 | PAN-6310 | M | medium | ok |  |  | browser-host (0.50), desktop-app (0.50) | Native desktop tabs: Electron cancels confirm/alert/prompt; bridge them to the person or agent. P14 (PAN-6050) merged. |
| 493 | PAN-6280 | XS | low | ok |  |  | browser-host (0.50) | Verify a physical USB FIDO key completes passkey flows in server Chromium; needs real hardware, so operator-run. P10 merged. |
| 494 | PAN-2358 | M | high | ok |  |  |  | PAN-2145 follow-up: restore PAN-1535 hardening in transformMessageForHarness (rewritten during conversations.ts decomposition) |
| 495 | PAN-2193 | S | high | ok |  |  | conversation-runtime (0.50), project-home (0.50) | Held issues (objection/parked/vetoed/needs-handoff) are invisible in the Command Deck tree |
| 496 | PAN-1984 | XS | high | ok |  |  |  | Migrate or delete the 18 dead panopticon.db modules referenced by ~30 test files (#1983 follow-up) |
| 497 | PAN-1913 | XS | high | ok |  |  |  | Project description: show on click, edit in dashboard, mirror into the project layer (and document what's in .pan and ~/.panopticon) |
| 498 | PAN-6227 | M | medium | needs-refinement |  |  | bots (0.50) | Tracking log for bot-connection snags; its own fixes moved to PAN-6236 and PAN-6230, so nothing is left to implement here. |
| 499 | PAN-955 | S | high | ok |  |  | workspace-docker (0.50) | Workspace devcontainer template versioning + re-render on demand |
| 500 | PAN-807 | L | high | ok |  |  |  | Epic C: Workspace state sanity on spawn |
| 501 | PAN-471 | M | high | ok |  |  | connect-integrations (0.50), costs (0.50) | Cost reconciler: auto-trigger on agent lifecycle events with debounce |
| 502 | PAN-2717 | S | medium | ok |  |  |  | conversation permission waits missing from Awareness; strengthen alert pulse |
| 503 | PAN-3701 | L | high | ok |  |  |  | Four separate first-party LLM client stacks; consolidate onto effect/unstable/ai LanguageModel + ExecutionPlan. PRD written. |
| 504 | PAN-2563 | S | medium | ok |  |  | desktop-app (0.50), setup-onboarding (0.50), workspace-docker (0.50) | npm-flavor desktop (npx @overdeck/desktop) lacks node_modules for the server's externalized deps |
| 505 | PAN-7141 | M | medium | ok |  |  | desktop-app (0.90) | Desktop app started by npx or npm -g runs from files a later install replaces, so lazy imports fail; PAN-7119's copy is the pattern. |
| 506 | PAN-8392 | S | medium | ok |  |  | desktop-app (0.70) | With a folder called dist in its path, the desktop app cannot find its worker scripts, so database reads fail. /Applications is fine. |
| 507 | PAN-6597 | S | medium | ok |  |  | okf-knowledge (0.50), skills (0.50) | Every /okf command and pan knowledge fail when the first python3 lacks PyYAML; pan install must supply it and pan doctor report it. |
| 508 | PAN-5867 | S | medium | ok |  |  | conversation-list (0.50) | Palette: return conversationsTotal and show a 'Show N more conversations' row when more than 15 match. |
| 509 | PAN-5866 | M | medium | ok |  |  |  | Record the sender of each delivered message so conversation search ranks operator words above agent reports. |
| 510 | PAN-4303 | S | medium | needs-refinement |  |  | codex-runtime (0.50) | Steer busy Codex app-server turns via turn/steer; verify first whether turn/start already steers. Needs PAN-4292's steerKind. |
| 511 | PAN-2501 | S | medium | ok |  |  |  | deleteResourceVenvEffect's HttpRouter.schemaParams call fails typecheck under the root tsconfig (masked by src/dashboard/** exclusion) |
| 512 | PAN-2492 | S | medium | needs-refinement |  |  | github-api (0.50) | pane-detected waits (rate-limit/session-resume) surface as 'needs you' but cannot be answered from the dashboard |
| 513 | PAN-6030 | S | medium | ok |  |  | costs (0.50) | Costs page shows a 'null' issue row with $14,821; fold string-null cost rows into unattributed and fix the writer. Clear ACs. |
| 514 | PAN-5865 | M | medium | ok |  |  | ci-workflows (0.50), costs (0.50) | Add a calibrated traced-cost assertion beside Linux pid-net so budget 50 still catches slow leaks; confirm Herdr churn first. |
| 515 | PAN-2454 | S | medium | ok |  |  |  | ratchet audit fails per-commit on push ranges whose NET baseline delta is zero |
| 516 | PAN-2428 | XS | medium | ok |  |  | workspace-docker (0.50) | MYN workspace Traefik routing broken post-rebrand |
| 517 | PAN-4250 | XS | medium | ok |  |  | model-catalog (0.50) | Stale dated CONVERSATION_TITLE_MODEL literal throws UnknownModelError when titleModel config is unset; one-line fix plus audit |
| 518 | PAN-2287 | S | medium | ok |  |  | terminal-delivery (0.50) | every supervisor.log line written twice |
| 519 | PAN-5372 | XS | medium | ok |  |  | stage-dock (0.50) | First split in a Stage deck remounts the open pane, silently dropping an unsaved editor draft; fix with a stable key per paneId. |
| 520 | PAN-3661 | XS | medium | ok |  |  | composer-chat (0.50), review-pipeline (0.50) | Secure review-mode dispatch dropped the HTTP-200 semantic-rejection surface; two frontend tests fail locally while CI stays green. |
| 521 | PAN-3288 | XS | medium | ok |  |  | workspace-docker (0.50) | Dev-checkout preflight: after a git pull that adds a dep, the CLI dies with ERR_MODULE_NOT_FOUND instead of saying 'run bun install'. |
| 522 | PAN-3164 | XS | medium | ok |  |  | reload-deploy (0.50), workspace-docker (0.50) | probeUatStack reports readiness from container count, so the UI offers 'Open UAT frontend' while the API is still resolving Maven deps. |
| 523 | PAN-5436 | L | medium | ok |  |  | composer-chat (0.50) | React Compiler burn-down for components/chat: 44 skips in 30 files, then drop 163 manual memo sites. PAN-4561 has merged. |
| 524 | PAN-5438 | L | medium | ok |  |  | left-column (0.50), project-home (0.50), stage-dock (0.50) | React Compiler burn-down for Command Deck, Stage, frame, dock: 56 skips, 237 memo sites. PAN-4561 has merged. |
| 525 | PAN-5366 | M | medium | ok |  |  | composer-chat (0.50), memory (0.50) | Conversation page cannot show whether per-turn memory injection reaches it; add a state route and a status-line part. |
| 526 | PAN-5792 | XS | high | ok |  |  | gitlab-forge (0.50) | Fix on main (bc733bb0b83, 31552d1bdc1); left open until a held-for-UAT GitLab MR is seen staying ready past the gate TTL. |
| 527 | PAN-3829 | L | medium | ok |  |  | agent-hooks (0.50) | Managed Claude launch home: overlay hooks/settings/plugins/auth without touching native ~/.claude (draft at handoff/20260909/main) |
| 528 | PAN-2280 | M | medium | ok |  |  | agent-liveness (0.50), conversation-runtime (0.50) | Resumed conversations wedge without writing transcripts when dashboard is black-holed |
| 529 | PAN-2197 | S | medium | ok |  |  | agent-isolation (0.50), codex-runtime (0.50), github-api (0.50) | work agents skip `pan done` (manual push instead) |
| 530 | PAN-2069 | XS | medium | ok |  |  | agent-hooks (0.50), review-pipeline (0.50) | caveman: follow-up gaps |
| 531 | PAN-5921 | M | medium | ok |  |  | resources-page (0.50) | Resources Disk: Remove workspace of a closed issue via the action door, refusing dirty, unpushed, nested or polyrepo worktrees. |
| 532 | PAN-4208 | M | medium | ok |  |  |  | #4205 follow-ups: Effect-free config read for telemetry to hit <100ms pan --version; CI import test for lazy command targets |
| 533 | PAN-1846 | S | medium | needs-refinement |  |  | agent-liveness (0.50) | unbounded log growth |
| 534 | PAN-1830 | S | medium | ok |  |  | github-api (0.50), review-pipeline (0.50) | Reviewer stuck on gpt-5.5 rate-limit modal blocks REVIEWER_READY |
| 535 | PAN-1816 | S | medium | ok |  |  | review-pipeline (0.50) | Scratch/UAT-lifecycle issues (PAN-18031) enter the real pipeline: kanban, review convoys, agent registry |
| 536 | PAN-1795 | S | medium | ok |  |  | reload-deploy (0.50), xbrief-planning (0.50) | Codebase map bootstrapped in planning worktree is never promoted to main |
| 537 | PAN-1755 | S | medium | ok |  |  | reload-deploy (0.50) | uat stuck-assembly cap (30m) kills slow-but-alive assemblies and leaves orphaned conflict agents racing the next generation |
| 538 | PAN-3516 | XS | medium | ok |  |  | conversation-runtime (0.50), flywheel (0.50), skills (0.50) | Repo .claude/skills holds stale duplicates of pan-handoff, pan-flywheel and okf, so overdeck-dev sessions load outdated skill text. |
| 539 | PAN-3016 | M | medium | ok |  |  | anywhere-account (0.50) | Operator ask: every view should be URL-addressable; cockpit tabs, stage panes and several drawers are still local state. |
| 540 | PAN-5919 | XS | medium | ok |  |  | backlog-sequencer (0.50), order-books (0.50) | Backlog page order-book membership reads a promotedIssues Set that only grows; derive it from /api/orders data. |
| 541 | PAN-5862 | M | medium | ok |  |  |  | Stamp started_by on the remaining conversation creation doors and make startOrigin required. PAN-5849 merged; unblocked. |
| 542 | PAN-3890 | S | medium | ok |  |  | acp-harness (0.50), github-api (0.50) | opencode provider stream errors (rate limit) are invisible in the feed and never retried; first message dies silently |
| 543 | PAN-1673 | S | medium | ok |  |  | codex-runtime (0.50) | Regression: pi + gpt-5.5 fails with 'No API key for provider: openai-codex' (worked previously) |
| 544 | PAN-5227 | S | medium | ok |  |  | github-api (0.50), post-merge-closeout (0.50) | Closed-issue reaper re-checks every issue's state every 60 s, spending ~25% of the GitHub App REST bucket while idle. |
| 545 | PAN-5439 | L | medium | ok |  |  |  | React Compiler burn-down for explorer, God View, conversations, workspace, project: 40 skips, 132 memo sites. |
| 546 | PAN-1669 | S | medium | ok |  |  | reload-deploy (0.50) | restart-with-model doesn't emit a live event |
| 547 | PAN-1627 | M | medium | ok |  |  | agent-hooks (0.50), agent-liveness (0.50) | Substrate: Claude Code's native .claude/** settings-edit protection wedges in-scope work agents (un-overridable by PreToolUse auto-appr… |
| 548 | PAN-1624 | S | medium | ok |  |  | conversation-runtime (0.50) | pan handoff --author external: authored doc is socket_write-ten but never submitted |
| 549 | PAN-3901 | S | medium | ok |  |  | verification-gates (0.50) | test-skip gate has no audited exemption for opt-in live suites (skipIf on env/binary); allowlist row with justification |
| 550 | PAN-5437 | M | medium | ok |  |  |  | React Compiler burn-down for components/Settings: 60 skips in 31 files, 27 memo sites. PAN-4561 has merged. |
| 551 | PAN-3862 | L | medium | needs-refinement |  |  | terminal-delivery (0.50) | /agents-v2 machine session explorer over Herdr + all tmux servers; local first, remote via the PAN-3762 environment model |
| 552 | PAN-1572 | M | medium | needs-refinement |  |  |  | Settings permission-mode can desync from the resolved mode; body cites the removed DSP flag and a renamed symbol — rewrite first |
| 553 | PAN-4627 | S | medium | ok |  |  |  | Homebrew Claude Code installs get a copy-only upgrade banner; make the brew plan runnable and auto-upgrade outdated runnable installs. |
| 554 | PAN-1571 | S | medium | ok |  |  | conversation-runtime (0.50), terminal-delivery (0.50) | Large multi-line pastes (handoff docs) land unsubmitted |
| 555 | PAN-1565 | S | medium | ok |  |  |  | Defensive mitigation: auto-recover conversations poisoned by Claude Code thinking-block resume 400 (upstream #63147) |
| 556 | PAN-5312 | S | medium | ok |  |  | verification-gates (0.50) | Quality-gate admission: a head that can never fit alone serializes every gate behind it. |
| 557 | PAN-5982 | S | medium | ok |  |  | remote-fly (0.50) | Fly remote start dies on a transient exec 408 during machine setup: no step label, no retry, no progress in the spawn log. |
| 558 | PAN-5241 | L | medium | ok |  |  | remote-fly (0.50) | Spill work agents to linked machines, then Fly, when this machine is full, up to operator caps. |
| 559 | PAN-1449 | S | medium | ok |  |  | memory (0.50) | Memory extraction still failing; the live symptom PAN-4370 closed and PAN-4374 adds a working provider; layout half remains |
| 560 | PAN-5562 | M | medium | ok |  |  | costs (0.50) | pan cost today/week/month/report read dead per-day files and print $0; budgets never accrue; Costs page Event Count wrong. |
| 561 | PAN-5576 | S | medium | ok |  |  | tts-voice (0.50) | Moonshine, the default dictation provider, has no sidecar on npm installs; pan install builds only in a source checkout. |
| 562 | PAN-5264 | M | medium | ok |  |  | github-api (0.50) | Attribute the app-rest GitHub caller (1,422 untraced App REST calls/hour), then cut the largest path. |
| 563 | PAN-5440 | L | medium | ok |  |  | xbrief-viewer (0.40) | React Compiler burn-down for all remaining components: 78 skips in 42 files, 288 memo sites. Largest group; do last. |
| 564 | PAN-3616 | S | medium | needs-refinement |  |  | reload-deploy (0.50), top-bar (0.50) | Planned restarts show an alarming banner. Merged PAN-8411 now sends a restart notice; check what is left, then close. |
| 565 | PAN-5556 | M | medium | ok |  |  | desktop-app (0.50) | Desktop app tray status, six notification switches, Open Workspace menu and Linux launch-at-login are dead controls; fix or hide. |
| 566 | PAN-5322 | S | medium | ok |  |  | project-home (0.50) | CodeRabbit follow-up on PR #5319: unguarded identifier.toUpperCase(), modal focus, needs-you rows that open nothing. |
| 567 | PAN-7874 | S | low | ok |  |  | tts-voice (0.70) | 4 CodeRabbit findings on the voice trial scripts (PR #7870); 3 Major, one a run that may not stop at its deadline. |
| 568 | PAN-5317 | S | medium | ok |  |  | codex-runtime (0.50) | CodeRabbit follow-up on PR #5127: route live Codex app-server sends correctly; no replayable mail for keyed sends. |
| 569 | PAN-5988 | XS | medium | ok |  |  |  | 4 Minor CodeRabbit findings on merged PAN-5974 PR #5984: 2 watchdog.ts (overlap PAN-5987 item 2), 2 docs wording. |
| 570 | PAN-6166 | XS | medium | ok |  |  | pipeline-state (0.50) | 2 Minor CodeRabbit findings on merged PAN-6144 PR #6163: plan-run name mismatch, journal read failure hiding turn-end item. |
| 571 | PAN-6216 | XS | medium | ok |  |  |  | 2 Minor CodeRabbit findings on merged PAN-6212 reconciler fix: eventsImported undercount, oversized unterminated last line unreported. |
| 572 | PAN-7098 | XS | medium | ok |  |  | ci-workflows (0.60) | 2 Minor CodeRabbit findings on merged PAN-7089 PR #7095: mixed stdout/stderr in retry classification, guard misses bun options. |
| 573 | PAN-7126 | XS | medium | ok |  |  |  | 3 Minor CodeRabbit findings on merged PAN-7061 PR #7120: Enter key on the board column button, drag wording in docs, a scroll test. |
| 574 | PAN-8506 | XS | medium | ok |  |  |  | 1 Minor CodeRabbit finding on merged PAN-8501 PR #8502: a possible gap in hiding secrets in message text. |
| 575 | PAN-7260 | S | medium | ok |  |  | backlog-sequencer (0.80), project-home (0.50) | 6 Minor CodeRabbit findings on merged PAN-7251: planning rows can drop off Home, and the Backlog page can hide a failed scan. |
| 576 | PAN-7725 | S | medium | ok |  |  | browser-host (0.80) | 6 Minor CodeRabbit findings on merged PAN-7711 PR #7722: a tab can be closed without a fresh look at whether it is in use. |
| 577 | PAN-8275 | XS | medium | ok |  |  | issue-view (0.90) | 3 Minor CodeRabbit findings on merged PAN-8265 PR #8271: focus lost on the close button, layout flips at 360 px, clipped text. |
| 578 | PAN-7741 | S | medium | ok |  |  | github-api (0.70), project-home (0.60) | 6 Minor CodeRabbit findings on merged PAN-7686 PR #7731: repository stars can be lost or listed under an old owner; two doc fixes. |
| 579 | PAN-8414 | S | medium | ok |  |  | ci-workflows (0.40), setup-onboarding (0.80) | 5 Minor CodeRabbit findings on merged PAN-8321 PR #8333: the Google row can vanish, Set up can stay after the install. |
| 580 | PAN-8419 | S | medium | ok |  |  | reload-deploy (0.70), top-bar (0.40) | 3 Minor CodeRabbit findings on merged PAN-8411 PR #8417: the notice can end early, a hung Deacon can outlive a shutdown. |
| 581 | PAN-8146 | XS | medium | ok |  |  | issue-view (0.40) | 2 Minor CodeRabbit findings on merged PAN-8088 PR #8094: issue IDs compared with case, and one doc line. |
| 582 | PAN-8295 | XS | medium | ok |  |  | issue-view (0.60) | 1 Minor CodeRabbit finding on merged PAN-8036 PR #8289: the merge rule disappears after a write without a pull request. |
| 583 | PAN-8341 | XS | medium | ok |  |  | issue-view (0.90) | 1 Minor CodeRabbit finding on merged PAN-8092 PR #8328: Recover agent can show for a live agent. |
| 584 | PAN-8294 | XS | medium | ok |  |  |  | 1 Minor CodeRabbit finding on merged PAN-8290 PR #8293: an older shared page status can replace the current one. |
| 585 | PAN-8366 | XS | medium | ok |  |  | costs (0.80) | 1 Minor CodeRabbit finding on merged PAN-4544 PR #8363: the cost cursor can stop at rows with the same time. |
| 586 | PAN-8551 | XS | medium | ok |  |  | approval-gate (0.40) | 1 Minor CodeRabbit finding on merged PAN-8545 PR #8547: parse a composed answer against the question that was asked. |
| 587 | PAN-8518 | XS | medium | ok |  |  | connect-integrations (0.70) | 2 Minor CodeRabbit findings on merged PAN-8503 PR #8510: a reminder for a settled message, a late no-answer line. |
| 588 | PAN-8394 | XS | medium | ok |  |  | desktop-app (0.50) | 2 Minor CodeRabbit findings on merged PAN-8390 PR #8391: old screenshots stay, and early startup output is missing from app.log. |
| 589 | PAN-8399 | S | medium | ok |  |  | bots (0.80), connect-integrations (0.40) | 4 Minor CodeRabbit findings on merged PAN-8194 PR #8397: rejected uploads are dropped silently, a failed stop loses the request. |
| 590 | PAN-7550 | XS | low | ok |  |  | github-api (0.30) | 2 Minor CodeRabbit findings on merged PAN-7548 PR #7549: stale project of a folder that returns, and a gap in one test. |
| 591 | PAN-7486 | XS | medium | ok |  |  | memory (0.50) | 3 CodeRabbit findings on merged PAN-7461 PR #7472; the Major one: a failed rewrite of the memory hook script stops pan sync. |
| 592 | PAN-8138 | S | medium | ok |  |  |  | Memory docs promise capture for every session; only some harnesses and roles have it. |
| 593 | PAN-8140 | XS | medium | ok |  |  |  | The Knowledge page says agents see all active facts at launch; a part is left out for lack of room. |
| 594 | PAN-8123 | XS | low | ok |  |  | memory (0.60) | Memory hints from workspaces without an issue show the text "null" as issue. |
| 595 | PAN-8141 | XS | low | ok |  |  |  | The setting for the memory sidebar refresh interval does nothing. Connect it or remove it. |
| 596 | PAN-7468 | XS | medium | ok |  |  | post-merge-closeout (0.60) | 2 Minor CodeRabbit findings on merged PAN-7452 PR #7456: old close-out outlooks survive a Deacon exit; a failed read asks for a person. |
| 597 | PAN-7237 | S | medium | ok |  |  |  | 3 minor findings on the PAN-7177 pull request: container stats and Needs-you can show old state for a few seconds. |
| 598 | PAN-7147 | XS | medium | ok |  |  | conversation-list (0.60) | 1 Minor CodeRabbit finding on merged PAN-7110 PR #7127: phone thread list treats an empty summary as archived-only children. |
| 599 | PAN-6323 | S | medium | ok |  |  |  | 7 Minor CodeRabbit findings on merged PAN-6315 PR #6322: trace coverage may read a different PRD, AC-failure text omits trailers. |
| 600 | PAN-5565 | XS | medium | ok |  |  |  | CodeRabbit follow-up on merged PAN-5541: close only the answered request; keep seeded queries fresh in a test. |
| 601 | PAN-5903 | M | medium | ok |  |  | resources-page (0.50) | Resources: close one agentless pane or all idle ones via the action door; bulk close skips unknown-children panes. |
| 602 | PAN-5560 | S | medium | ok |  |  |  | pan docs reindex ignores docs.* config and, from an npm install, silently overwrites a full index with a partial corpus. |
| 603 | PAN-2976 | L | medium | ok |  |  | acp-harness (0.50) | Generalize the ACP harness to any capability-passing ACP CLI: named adapters plus a config-declared custom-agent escape hatch. |
| 604 | PAN-1444 | S | medium | ok |  |  | setup-onboarding (0.50) | Follow-up to PAN-1416: dashboard port lockfile + pan doctor multi-instance check |
| 605 | PAN-5981 | S | medium | ok |  |  | costs (0.50), remote-fly (0.50), resources-page (0.50) | Resources page prices every Fly Machine 'not measured': priceFlyMachine is still a stub after PAN-5841 added the price table. |
| 606 | PAN-2469 | S | medium | ok |  |  | connect-integrations (0.50), review-pipeline (0.50), swarm-strike (0.50) | Assembly landed (mergeReadySlots + finalization); remaining: alarm when all slots merged but no review requested. Swarm dormant. |
| 607 | PAN-5905 | S | medium | ok |  |  | remote-fly (0.50), resources-page (0.50) | Resources paid band: Stop and Destroy a Fly Machine through the existing Fly door; merge-run refusal applies. |
| 608 | PAN-1433 | S | medium | ok |  |  |  | Conversation agents can leave host main repo in abandoned git rebase state for hours |
| 609 | PAN-5906 | L | medium | ok |  | PAN-5903, PAN-5905 | resources-page (0.50) | Resources: per-issue Release everything, merge-guarded stack actions, bulk select; also deletes duplicate Stacks and dead row list. |
| 610 | PAN-1416 | S | medium | ok |  |  |  | Workspace-spawned dashboards must never claim the canonical dashboard port |
| 611 | PAN-5904 | M | medium | ok |  |  | resources-page (0.50) | Resources System section plus operator-confirmed Kill / Kill tree for unowned host processes, pid bound to start time. |
| 612 | PAN-5946 | M | medium | ok |  |  |  | CodeRabbit follow-up on merged PAN-5847 (PR #5944): 18 minor findings, incl. compaction dropping appends and stale refresh races. |
| 613 | PAN-5582 | S | medium | ok |  |  | anywhere-account (0.50) | 11 CodeRabbit doc findings on merged PAN-5500 PR #5581; 1 Major: push-notifications must enable token sign-in before manual Serve. |
| 614 | PAN-4151 | L | medium | needs-refinement |  |  | conversation-runtime (0.50), gitlab-forge (0.50) | Deferred remainder of PAN-3822/#4067: GitLab MR sync, PR page + search, handoff link copy, diffstat, link-dialog a11y, sync throttle |
| 615 | PAN-1330 | S | medium | ok |  |  | terminal-delivery (0.50), xbrief-planning (0.50) | CLI cannot address planning-*/specialist-* sessions |
| 616 | PAN-1173 | S | medium | ok |  |  |  | pan show <bare-number> derives wrong agent ID for PAN-prefixed issues |
| 617 | PAN-3354 | XS | medium | ok |  |  | conversation-runtime (0.50) | The archive write door accepts kind=main, hiding a project's singleton workspace with no unarchive affordance in the UI. |
| 618 | PAN-3178 | XL | medium | ok |  |  |  | Make worktrees and diffs first class: +/- badge, dedicated Changes surface, conversation worktrees. PRD and mockup exist. |
| 619 | PAN-5571 | XS | medium | ok |  |  | conversation-runtime (0.50), left-column (0.70), project-home (0.50) | Archived (N) expander never renders: list fetch omits includeArchived, so archived workspaces vanish with no UI way back. |
| 620 | PAN-7167 | S | medium | ok |  |  | left-column (0.80), project-home (0.50) | Unknown-status tickets count as Active and can read '0 of N merged'; add an Unknown tab. PAN-7130's state is on main: unblocked. |
| 621 | PAN-3017 | S | medium | ok |  |  | reload-deploy (0.50) | The issue-page UAT panel renders only inline actions, so restart/rebuild/stop are unreachable outside the rail's context menu. |
| 622 | PAN-3873 | M | medium | ok |  |  | github-api (0.50) | GitHub event delivery: support gh webhook forward alongside smee with guided setup, settings exposure, and docs |
| 623 | PAN-5346 | S | medium | ok |  |  | reload-deploy (0.50) | Auth docs misstate #overdeck_token delivery, the Origin rule and 401 troubleshooting; PAN-5344 fix has landed. |
| 624 | PAN-1150 | S | medium | ok |  |  | model-catalog (0.50) | Settings: "Anthropic is not configured" warning persists in Model Routing after claude /login (Provider tab disagrees) |
| 625 | PAN-1149 | S | medium | ok |  |  | model-catalog (0.50) | v0.9.3 upgraders: stale workhorses.mid: claude-sonnet-4-7 in config.yaml keeps breaking Model Routing saves |
| 626 | PAN-1129 | S | medium | ok |  |  | review-pipeline (0.50) | Review-request route pushes wrong branch name: 'feature/977' instead of 'feature/pan-977' |
| 627 | PAN-1128 | S | medium | needs-refinement |  |  | mcp-surface (0.50) | Channels: false banner at conversation start. PAN-8474 and PAN-8520 remove Channels; close it after them. |
| 628 | PAN-1113 | S | medium | ok |  |  | conversation-list (0.50), review-pipeline (0.50) | Conversations sidebar lets you message review-specialist sessions, which derails them silently |
| 629 | PAN-1068 | S | medium | ok |  |  |  | PAN-1048 deferred findings: security, correctness, and model validation gaps |
| 630 | PAN-3938 | M | medium | needs-refinement |  |  | acp-harness (0.50), cliproxy (0.50) | Run Muse Spark under Claude Code via cliproxy — only the paid Zen model is routable; free tier is OpenCode-client gated; needs credit… |
| 631 | PAN-932 | S | medium | ok |  |  | spanning-members (0.50) | pan done: polyrepo uncommitted changes check + existing MR handling |
| 632 | PAN-927 | M | medium | ok |  |  | workspace-docker (0.50) | Rewrite containerize route: dead code, orphan processes, no pending-op tracking |
| 633 | PAN-5497 | S | medium | ok |  |  | skills (0.50) | Follow-up: accept pack groups in pan skills add, add_skills and the Add skills dialog; PAN-5464 and PAN-5465 merged. |
| 634 | PAN-7373 | M | medium | ok |  |  | skills (0.80) | Add ECC (329 skills) as a known pack: small default set, rest on by module. Needs a fork and a read of its skills before pinning. |
| 635 | PAN-7847 | S | medium | needs-refinement |  |  | skills (0.80) | Carry out the operator's four choices on Tailwind, Radix and TanStack skills. The answers are still open under Needs you. |
| 636 | PAN-7925 | L | medium | needs-refinement |  |  |  | Ready-made recurring checks that end in findings. Held for a design: the operator wants a clickable proposal first. |
| 637 | PAN-5894 | M | medium | ok |  |  | costs (0.50), remote-fly (0.50) | Show Fly compute cost on the Costs page and per-issue cost views; mockup first; PAN-5841 (compute cost API) closed. |
| 638 | PAN-5895 | S | medium | ok |  |  | costs (0.50), remote-fly (0.50) | Find Fly machines Overdeck never started and report them as unattributed compute cost; PAN-5841 closed. |
| 639 | PAN-3732 | S | medium | ok |  |  | codex-runtime (0.50), conversation-runtime (0.50) | Codex handoff serializes a large rollout twice (~286MB peak RSS on 50MB); serialize once or stream. |
| 640 | PAN-3700 | M | medium | ok |  |  | acp-harness (0.50) | pan acp serve would let Zed and other ACP clients drive Overdeck conversations through canonical doors. PRD written. |
| 641 | PAN-5907 | M | medium | ok |  | PAN-5897, PAN-5903, PAN-5904, PAN-5905, PAN-5906 | resources-page (0.50) | Resources Needs-attention section; each entry opens its action's confirmation. Last of the action children. |
| 642 | PAN-3132 | M | medium | ok |  |  | deft-sageox (0.50), xbrief-planning (0.50) | xBRIEF v0.9 agentic dispatch fields are half-adopted as a behavior accident; make difficulty/filesScope/verifyCommands a contract. |
| 643 | PAN-3290 | XS | medium | ok |  |  | xbrief-planning (0.50) | xBRIEF items can carry empty metadata.traces, so docs items sit unanchored in the requirement traceability graph. |
| 644 | PAN-3909 | M | medium | needs-refinement |  |  | agent-liveness (0.50) | One agents read door (operator-directed); the cut deleted the agents table and made liveness.ts canonical — re-scope what remains |
| 645 | PAN-2659 | S | medium | ok |  |  | xbrief-planning (0.50) | acquireRecordLock survives for the planning auto-start consent lock; an ownerless lock after a crash is never reclaimed. |
| 646 | PAN-3831 | S | medium | ok |  |  | model-catalog (0.50) | Model picker: gray out models whose provider has no API key or subscription login (per-provider readiness resolver) |
| 647 | PAN-538 | S | medium | ok |  |  | reload-deploy (0.50) | pan reload freshness guard must also verify the frontend bundle |
| 648 | PAN-1164 | M | medium | ok |  |  |  | Conversation diff summaries update live over WebSocket (drop 5s polling) |
| 649 | PAN-3563 | S | medium | needs-refinement |  |  | agent-liveness (0.50) | pan unstick is gone; verify whether a spawned-but-never-briefed role agent can still read as running forever under liveness.ts |
| 650 | PAN-1041 | M | medium | ok |  |  |  | Audit and consolidate REMOTE/LOCAL gates in work-agent prompt template |
| 651 | PAN-924 | L | medium | needs-refinement |  |  |  | Spike: evaluate GitNexus for Panopticon integration |
| 652 | PAN-4568 | XS | medium | ok |  |  | codex-runtime (0.50) | Codex sub-agent turn start shows thread: not sub: label; adoption lands one frame late. PAN-4563 replay test has landed. |
| 653 | PAN-3530 | S | medium | ok |  |  |  | Four God View components poll on 30s timers instead of the documented /ws/rpc event contract. |
| 654 | PAN-3131 | L | medium | ok |  |  | xbrief-planning (0.50) | Support xBRIEF planRef sharding so a 1.1MB/227-item plan stops making every finalize failure whole-plan-fatal. |
| 655 | PAN-3057 | S | medium | needs-refinement |  |  | agent-liveness (0.50) | Compaction tracking is gone; remaining bug = GPT-5.6 context window declared twice (372K vs 150K); verify separately |
| 656 | PAN-3892 | M | medium | needs-refinement |  |  | review-pipeline (0.50) | Substrate review follow-ups deferred from PAN-3845 (minor findings, config clear-sentinel); split into workable items |
| 657 | PAN-863 | M | medium | ok |  |  | post-merge-closeout (0.50) | One-shot sweep of stale feature branches and worktrees predating the reaper |
| 658 | PAN-817 | M | medium | ok |  |  | xbrief-planning (0.50) | Improve planning dialog layout and content fit |
| 659 | PAN-646 | XS | medium | needs-refinement |  |  | xbrief-planning (0.50) | Cancel no longer clears beads or a record; a Recover workflow now means reopening the tracker issue and re-planning |
| 660 | PAN-532 | M | medium | ok |  |  | model-catalog (0.50) | Per-project and per-issue model overrides for pipeline roles |
| 661 | PAN-2626 | M | medium | ok |  |  | composer-chat (0.50), model-catalog (0.50), workspace-docker (0.50) | allow composer model switching within the same model family (e.g. Sonnet → Fable) |
| 662 | PAN-5231 | S | medium | ok |  |  |  | Explorer: retrying Send through pipeline after a partial failure creates a second issue and branch. |
| 663 | PAN-5575 | S | medium | ok |  |  | tts-voice (0.50) | TTS Voice Map and Utterance Templates offer 10 event keys nothing emits; mapped voices and templates never apply. |
| 664 | PAN-5574 | S | medium | ok |  |  | tts-voice (0.50) | Settings TTS Rate is sent to the Qwen3-TTS daemon, which ignores it; fix in the daemon or remove the control. |
| 665 | PAN-2625 | XS | medium | ok |  |  | setup-onboarding (0.50) | auto-run /pan-new-project on project creation + setup banner, checklist, teaching empty states, and a guided demo issue |
| 666 | PAN-5577 | S | medium | ok |  |  | tts-voice (0.50) | Settings Voice input device, output device and volume are saved to localStorage but nothing reads them. |
| 667 | PAN-2582 | M | medium | ok |  |  | lanes (0.50), swarm-strike (0.50), xbrief-planning (0.50) | show slot assignments on the vBRIEF DAG + unify swarm/tiered terminology (Lead/Crew or Trunk/Lanes) |
| 668 | PAN-2566 | L | medium | ok | ✓ |  |  | Triage list of genuine Traycer capability gaps; a container for child issues, not directly workable. |
| 669 | PAN-2565 | M | medium | ok |  |  |  | Multi-agent conversations: N agent sessions in one task surface with agent-to-agent messaging |
| 670 | PAN-3735 | S | medium | ok |  |  | agent-isolation (0.50) | Sandboxed pan CLI reports 'dashboard down, run pan up' when the real cause is no network; sends agents down the wrong path. |
| 671 | PAN-3054 | M | medium | ok |  |  | costs (0.50) | Benchmark matrix, redesigned 2026-09-29 as E6 of the model-routing PRD; its medians feed PAN-4364 and PAN-4367 |
| 672 | PAN-2977 | M | medium | ok |  | PAN-2976 | acp-harness (0.50), setup-onboarding (0.50) | Settings surface that detects installed ACP CLIs, renders the capability checklist, and guides login without a manual terminal. |
| 673 | PAN-2557 | M | medium | ok |  |  | memory (0.50), project-home (0.50), reload-deploy (0.50) | project-level 'Restart All' context action |
| 674 | PAN-3772 | XS | medium | ok |  |  | composer-chat (0.50) | Conv view renders Claude Code's synthetic 'no visible output' nudge as an operator message; should read as plumbing. |
| 675 | PAN-3853 | S | medium | needs-refinement |  |  | review-pipeline (0.50) | Review synthesizer self-declared an operator override; that override door was deleted by the cut — verify on the PR-review path |
| 676 | PAN-3830 | S | medium | ok |  |  | acp-harness (0.50) | OpenCode provider: curate picker models via Settings favorites (OpenRouter pattern) instead of listing every discovered model |
| 677 | PAN-4924 | S | medium | ok |  |  | model-catalog (0.50) | linked-machines.mdx promises switch model for running conversations; dashboard disables it. Fix docs or add the control. |
| 678 | PAN-4367 | M | medium | ok |  |  | model-catalog (0.50) | Replace inherited capability scores for Sonnet 5.5, GPT-6 Sol/Luna with measured ones; eval harness has closed |
| 679 | PAN-2443 | M | medium | ok |  |  | costs (0.50) | OpenTelemetry GenAI semconv |
| 680 | PAN-2442 | M | medium | ok |  |  | acp-harness (0.50), conversation-runtime (0.50), terminal-delivery (0.50) | Agent Client Protocol (ACP) as Overdeck's structured control plane |
| 681 | PAN-2409 | M | medium | ok |  |  |  | enforce the workspace boundary |
| 682 | PAN-5145 | S | medium | ok |  |  | cliproxy (0.50), model-catalog (0.50) | CLIProxy oauth-model-alias hides gpt-6-sol, gpt-5.6-terra and gpt-5.6-luna by their own ids on claude-code. |
| 683 | PAN-5201 | XL | medium | ok |  |  | tts-voice (0.50) | Speaker-aware STT: diarizing engines (Speechmatics, AssemblyAI, Muse, Voxtral, NeMo) and one VoiceSettings contract. |
| 684 | PAN-2392 | M | medium | needs-refinement |  |  | costs (0.50) | Standing Crew survives; panel becomes a cost view from cost_events + tier-metrics; verdict/escalation columns need a new source. |
| 685 | PAN-2335 | XS | medium | ok |  |  | backlog-sequencer (0.50), review-pipeline (0.50) | chore: review the full open backlog for junk/stale/nonsensical issues |
| 686 | PAN-3767 | S | medium | ok |  |  | model-catalog (0.50) | Model switch could hang at 'Saving…'; onError toast landed, remaining work is reproducing the hang on a healthy server. |
| 687 | PAN-3615 | S | medium | needs-refinement |  |  | tts-voice (0.50) | TTS silent 9+ days from four stacked failures; three already fixed, only follow-ups remain — rescope to what is left. |
| 688 | PAN-3558 | S | medium | ok |  |  | conversation-runtime (0.50) | Subagent rail shows no model or provider, so mixed-model orchestration needs a transcript open per row to see what it is running. |
| 689 | PAN-3058 | M | medium | ok |  |  |  | Ship named crew presets that populate the whole tiered_execution block so operators don't hand-build the crew table. |
| 690 | PAN-2288 | L | medium | ok |  |  | reload-deploy (0.50), terminal-delivery (0.50) | tmux managed-server: lossless auto-migration of dirty-founded servers + boot-time ensure call |
| 691 | PAN-4366 | M | medium | ok |  |  | model-catalog (0.50) | Plan the Haiku 4.5 successor and give workhorse:cheap a consumer or drop it; gated on E4 summary-faithfulness |
| 692 | PAN-5314 | S | medium | ok |  |  | cliproxy (0.50) | CodeRabbit follow-up on PR #5313 (CLIProxy pool): body-read timeout, cache-miss coalescing, reset timestamps. |
| 693 | PAN-5267 | S | medium | ok |  |  |  | CodeRabbit follow-up on PR #5266: escalation limit and caching transient GraphQL errors as missing issues. |
| 694 | PAN-2004 | M | medium | ok |  |  | xbrief-planning (0.50) | Resumable Planning node: double-click a planned issue's Planning to resume the planning agent |
| 695 | PAN-5896 | S | low | ok |  |  | costs (0.50), remote-fly (0.50) | Record Fly Sprite runtime as compute cost events; the Sprites provider (PAN-5838) has merged. |
| 696 | PAN-5910 | L | medium | ok |  |  | remote-fly (0.50) | Run work agents on Fly Sprites (pan start --remote --machine sprites); split from PAN-5838, which has merged. |
| 697 | PAN-5912 | M | medium | ok |  |  | remote-fly (0.50) | Dashboard and doctor surfaces for Sprites: add-Sprite dialog, machine picker option, paid band, doctor token row. |
| 698 | PAN-1967 | M | medium | needs-refinement |  |  | flywheel (0.50) | Flywheel must re-validate (re-plan) pre-cutover plans before implementing them |
| 699 | PAN-1965 | M | medium | ok |  |  | pipeline-state (0.50) | Project pipeline view: true-state buckets + lens reconciliation (pipeline as exception queue) |
| 700 | PAN-1937 | M | medium | ok |  |  | costs (0.50) | feat: data export |
| 701 | PAN-1926 | M | medium | ok |  |  | swarm-strike (0.50) | --big flag to lift strike's precision-only scope guard (operator-authorized larger strikes) |
| 702 | PAN-1916 | M | medium | ok |  |  |  | configurable web search providers (Exa, Tavily, Brave, Perplexity) |
| 703 | PAN-1854 | M | medium | ok |  |  | conversation-runtime (0.50) | Define handoff strategy for large conversations: external vs source authoring + tail-biased read |
| 704 | PAN-1853 | M | medium | ok |  |  | conversation-runtime (0.50) | Surface a transcript-size warning on growing conversations (2 MB warn / 10 MB strong-nudge tiers) |
| 705 | PAN-1852 | XS | medium | ok |  |  | model-catalog (0.50) | Capability-tiered work-agent model selection: difficulty→capability-floor routing from benchmark-anchored eval data |
| 706 | PAN-1844 | M | medium | ok |  |  | project-home (0.50) | Deep-linkable Command Deck: reflect selected issue/agent in the browser URL + make activity notifications link to the specific view |
| 707 | PAN-5202 | XL | medium | ok |  | PAN-5201 | tts-voice (0.50) | Flux: experimental live meeting page capturing open items, ticket proposals and diagrams. Depends on PAN-5201. |
| 708 | PAN-5141 | M | medium | ok |  |  | anywhere-account (0.50), reload-deploy (0.50), review-pipeline (0.50) | Reviewer pairing code: multi-day, reusable, restart-safe code so app store review can pair unattended. |
| 709 | PAN-1839 | M | medium | ok |  |  |  | Settings → Providers: show each provider's default harness in the collapsed row (no expand needed) |
| 710 | PAN-1776 | M | medium | ok |  |  | terminal-delivery (0.50) | Hot-updatable message delivery: version-stamped supervisors + server-side delivery logic |
| 711 | PAN-4409 | M | medium | ok |  |  | okf-knowledge (0.50) | okf v0.2.0 is vendored (PAN-6596 merged). Left: injector filters and trust tiers, --ingest/--lint/--review, conditional ensureMnemos. |
| 712 | PAN-4410 | M | medium | needs-refinement |  | PAN-4409 | okf-knowledge (0.50) | Migrate overdeck-knowledge to OKF v0.2; set code_repo before the first migrate or sync stays a no-op. Open: who pushes direct commits. |
| 713 | PAN-2978 | S | medium | ok |  | PAN-2976, PAN-2977 | acp-harness (0.50), setup-onboarding (0.50) | Opt-in per-agent install recipes for ACP CLIs from the setup UI; deliberately separated for its supply-chain trust decision. |
| 714 | PAN-4878 | XS | low | ok |  |  |  | Delete dead ox curl installer in prereqs registry; PAN-4852 builds ox from the pinned fork commit, so ~/.local/bin/ox is never used. |
| 715 | PAN-1754 | M | medium | ok |  |  | model-catalog (0.50) | surface + edit the host claude CLI default model (~/.claude/settings.json) from the Settings page |
| 716 | PAN-1750 | M | medium | ok |  |  | codex-runtime (0.50), flywheel (0.50) | UAT assembly/conflict agent |
| 717 | PAN-1748 | M | medium | ok |  |  | reload-deploy (0.50) | reuse uat-assembly conflict resolutions across generations (rerere or resolution replay) |
| 718 | PAN-1685 | XS | medium | ok |  |  | model-catalog (0.50) | Show model capability icons in conversation dialogs + complete per-model vision (supportsImages) audit |
| 719 | PAN-1657 | M | medium | ok |  |  | review-pipeline (0.50) | feat: one-off double-check reviews with a user-specified agent/harness + settings-managed default reviewer |
| 720 | PAN-1656 | M | medium | ok |  |  | review-pipeline (0.50), skills (0.50) | Skills page: make it a full management surface (browse, review, edit, scope, sync status) |
| 721 | PAN-6420 | S | low | ok |  |  | browser-host (0.50), stage-dock (0.50) | Design Mode Send to throws in a pane window (no DeckNavigationProvider); fix reuses PAN-6404's created-conversation message. |
| 722 | PAN-1655 | M | medium | ok |  |  | review-pipeline (0.50), skills (0.50) | Skills: scope by audience AND by agent role (conversation/work/review/ship/plan/test), sync accordingly |
| 723 | PAN-6424 | M | low | ok |  |  | desktop-app (0.50), reload-deploy (0.50), stage-dock (0.50) | Dirty pane window can't follow a dashboard restart to a new origin; carry drafts across or show a clear moved state. |
| 724 | PAN-1654 | XS | medium | ok |  |  | skills (0.50) | run lint:skills from source via tsx, skip CLI dist build (salvaged from PAN-1615 workspace) |
| 725 | PAN-1653 | XS | medium | ok |  |  |  | batch local embedding in buildDocsIndex (salvaged from PAN-1617 workspace) |
| 726 | PAN-5309 | S | low | ok |  |  | flywheel (0.50) | CodeRabbit minor findings on the PAN-5283 Flywheel page redesign; verify each against main before fixing. |
| 727 | PAN-5308 | S | low | ok |  |  | cliproxy (0.50) | CodeRabbit findings on the PAN-5282 CLIProxy v8 upgrade: config-write ordering, Windows upgrade staging. |
| 728 | PAN-7075 | S | low | needs-refinement |  |  | host-memory (0.30) | Warn on very large or old conversations; the threshold is undecided and needs a few real records from memory-pressure.jsonl. |
| 729 | PAN-1545 | XS | medium | ok |  |  | conversation-list (0.50) | New Terminal button |
| 730 | PAN-1542 | XS | medium | ok |  |  |  | Spawn-refusal modal: render the three-button workflow on dirty-workspace 409 |
| 731 | PAN-5578 | XS | low | ok |  |  | skills (0.50), tts-voice (0.50) | pan-tts SKILL.md and EXTERNAL-EVENT-STREAM.md cite a private sidecar, port 3000, 2048-dim embeddings, stale catalog. |
| 732 | PAN-1485 | S | medium | needs-refinement |  |  | conversation-runtime (0.50) | Remaining scope after #4655 auto-settle: day-10 archive + favorite clearing; close-or-keep is an operator call. |
| 733 | PAN-1443 | M | low | stale |  |  | xbrief-planning (0.50) | Specs live directly under .pan/specs now; only check that no stale legacy files remain under docs/prds/ |
| 734 | PAN-1442 | M | medium | ok |  |  | tts-voice (0.50) | Follow-up to PAN-829: voice-sampler.html cleanup in pan-tts repo |
| 735 | PAN-1223 | M | medium | ok |  |  | desktop-app (0.50) | Auto-update for users in the field (npm + desktop binaries) |
| 736 | PAN-1165 | M | medium | ok |  |  | review-pipeline (0.50) | Lightweight review path for small/trivial PRs |
| 737 | PAN-1151 | XS | medium | ok |  |  |  | Anthropic Enterprise auth: distinguish from consumer subscription for Pi+Anthropic harness gating |
| 738 | PAN-4360 | S | medium | ok |  |  | setup-onboarding (0.50) | Add pan claude upgrade and offer the Claude Code upgrade in pan install / pan sync; PAN-4359 has closed |
| 739 | PAN-5911 | M | medium | needs-refinement |  |  | remote-fly (0.50) | Park idle Sprite links so Sprites pause instead of being destroyed; several design decisions still open in the body. |
| 740 | PAN-1037 | M | medium | ok |  |  | terminal-delivery (0.50), xbrief-planning (0.50) | Retire 'planning-' tmux prefix |
| 741 | PAN-3157 | XS | medium | ok |  |  | composer-chat (0.50), flywheel (0.50) | Rescoped: Awareness rail should show conv-flywheel as the Flywheel with its last tick (derive-status.ts) and link to /flywheel. |
| 742 | PAN-5067 | M | medium | ok |  |  | skills (0.50) | Skill overrides: bad-YAML issue file is overwritten on write (data loss), license detection gaps, Pi ignores --pack silently. |
| 743 | PAN-4908 | S | low | ok |  |  |  | Other remote-not-enabled messages name no file and the dead verb 'pan remote setup'; reuse PAN-4905's remoteEnabledHint(). |
| 744 | PAN-5130 | S | medium | ok |  |  |  | pan project add gains --issue-prefix for any tracker; --linear-team becomes a deprecated alias. Follow-up to closed PAN-51. |
| 745 | PAN-947 | M | medium | ok |  |  | conversation-list (0.50) | feat: project management actions in unified sidebar |
| 746 | PAN-903 | M | medium | ok |  |  |  | Detect ~/.claude.json corruption on startup and surface it in the dashboard |
| 747 | PAN-901 | XS | medium | ok |  |  |  | Settings: add Maintenance panel with Claude Code Organizer + Config Editor quick-launch |
| 748 | PAN-4308 | S | medium | ok |  |  | conversation-runtime (0.50), remote-fly (0.50), session-vault (0.50) | Settle reaped Fly remote transcripts into the Session Vault; PAN-4295 auto-reap landed, still blocked by PAN-2609 (engine). |
| 749 | PAN-675 | M | medium | needs-refinement |  |  | agent-liveness (0.50), github-api (0.50), reload-deploy (0.50) | Deacon: detect API rate-limit events, surface on dashboard, auto-restart when window resets |
| 750 | PAN-654 | L | medium | ok |  |  | setup-onboarding (0.50) | Project Setup Wizard |
| 751 | PAN-649 | M | medium | ok |  |  |  | Render Excalidraw drawings inline in Claude Code conversations |
| 752 | PAN-637 | XS | medium | ok |  |  | xbrief-planning (0.50) | Direct issue kickoff (skip planning) from dashboard UI |
| 753 | PAN-613 | M | medium | needs-refinement |  |  |  | Investigate thinking effort levels for agents |
| 754 | PAN-452 | M | medium | ok |  |  |  | Conversation input bar |
| 755 | PAN-450 | M | medium | ok |  |  |  | Adopt remaining Effect patterns |
| 756 | PAN-5154 | L | low | needs-refinement |  |  | github-api (0.50) | GitHub account, token and host per owner (work accounts, GHES). Not scheduled; needs a PRD first. |
| 757 | PAN-1066 | M | medium | ok |  |  |  | Complete PAN-1048 R5: retire dispatchParallelReview body and specialists.ts module |
| 758 | PAN-2936 | M | low | ok |  |  |  | Handle loop.max_steps_exceeded: detect and nudge agents to continue instead of stranding them |
| 759 | PAN-4373 | M | medium | ok |  |  | memory (0.50) | Optional Jev relevance filter for prompt-time memory injection candidates; both prerequisites have closed |
| 760 | PAN-2868 | M | low | ok |  |  | desktop-app (0.50) | Desktop window opens at fixed 1400×900 |
| 761 | PAN-2767 | M | low | ok |  |  | codex-runtime (0.50) | Expose Codex app-server conversation controls in the dashboard |
| 762 | PAN-7316 | S | low | needs-refinement |  |  |  | A list of flaky tests with counts, not a task: repair a listed test when it fails again. The recurring ones have their own issues. |
| 763 | PAN-2679 | M | low | ok |  |  | codex-runtime (0.50), conversation-runtime (0.50), skills (0.50) | conv-lookup skill: resolve transcripts for codex and pi harness conversations |
| 764 | PAN-2662 | M | low | ok |  |  | project-home (0.50) | Add project context-menu actions scoped to issues currently in the pipeline |
| 765 | PAN-2645 | M | low | ok |  |  | composer-chat (0.50) | Add opt-in Observation-first conversation view |
| 766 | PAN-2635 | XS | low | ok |  |  |  | pay down the 152-error src/dashboard/server typecheck debt |
| 767 | PAN-5066 | M | medium | ok |  |  | codex-runtime (0.50), skills (0.50) | Project skills in .pan/skills skip the CLI workspace fallback, never refresh, lose to bundled skills, and never reach Codex/Pi. |
| 768 | PAN-4350 | M | medium | needs-refinement |  |  | swarm-strike (0.50) | Re-dispatch budget for foreman items; issue itself flags an unresolved conflict with the no-stored-state rule |
| 769 | PAN-4003 | L | medium | ok |  |  |  | Parked: delete the ohmypi/omp harness, keep Pi; obsoletes 10 open ohmypi issues and shrinks PAN-3958's CH-7 scope |
| 770 | PAN-4368 | S | medium | ok |  |  | model-catalog (0.50) | Operator-run checklist: verify Sonnet 5.5 across switch-model, fork and compaction (model-locked thinking blocks) |
| 771 | PAN-2622 | M | low | ok |  |  |  | cloister.toml materializes ALL defaults into the user file |
| 772 | PAN-2600 | XS | low | ok |  |  | codex-runtime (0.50) | Retire the Codex TUI path after app-server burn-in (no-loss audit gate) |
| 773 | PAN-2533 | XS | low | ok |  |  | workspace-docker (0.50) | UAT workspace magic-link login 502: Traefik picks unreachable panopticon IP for multi-homed fe/api |
| 774 | PAN-2514 | M | low | ok |  |  |  | Claude Code Traffic Inspector |
| 775 | PAN-2449 | M | low | ok |  |  | github-api (0.50), xbrief-planning (0.50) | start-planning: GITHUB_REPOS env shadows projects.yaml github_repo; unknown IDs fall through to Linear and plan the wrong issue |
| 776 | PAN-5608 | S | low | ok |  |  | order-books (0.50) | Orders routes resolve .pan from raw project.path, CLI via issue_routing; latent split for routed projects. Never fired yet. |
| 777 | PAN-3940 | XL | low | ok | ✓ |  |  | Parked epic: event-driven plugin/hook system on pipeline-notifier + hygiene-scheduler; do not pick up until the journal has soaked |
| 778 | PAN-2406 | S | low | ok |  |  | post-merge-closeout (0.50) | Remaining scope: findAllWorkspacePaths must also enumerate -strike-wt and named-suffix worktrees; gaps 1 and 3 are moot. |
| 779 | PAN-4823 | XL | medium | ok | ✓ |  |  | Epic: Capacitor phone client for Anywhere without Tailscale; 15 children filed (#4828-4843); OD-1 settled; PAN-4774 done. |
| 780 | PAN-2353 | M | low | needs-refinement |  |  | anywhere-account (0.50), remote-fly (0.50) | Overdeck Anywhere P1b: Hermes external-agent bridge (scoped API + Fly 6PN) |
| 781 | PAN-5518 | S | medium | needs-refinement |  |  |  | roles.<role>.harness validates but no pipeline spawn reads it; CLI help says it is a default. Needs honor-or-retire decision first. |
| 782 | PAN-3133 | S | low | ok |  |  | xbrief-planning (0.50) | Evaluation spike for TRON encoding of prompt-bound xBRIEF payloads; savings are modest today since agents get a bounded slice. |
| 783 | PAN-5082 | XL | medium | ok |  |  | mcp-surface (0.50) | Move every MCP surface to SDK v2 for the 2026-07-28 spec while keeping 2025-11-25 clients; time it on PAN-5083 data. |
| 784 | PAN-2282 | M | low | ok |  |  | composer-chat (0.50), conversation-runtime (0.50) | Conversation view shows no history for ohmypi-harness conversations |
| 785 | PAN-2091 | XS | low | ok |  |  |  | delete dead IssueCockpitBody cockpit subtree (8 files, superseded by IssueMissionControl) |
| 786 | PAN-2085 | M | low | ok |  |  | agent-isolation (0.50) | Auto-isolate conversations in a lightweight git worktree (Conductor-style workspaces) |
| 787 | PAN-2083 | M | low | ok |  | PAN-1592 | composer-chat (0.50), workspace-docker (0.50) | Composer: a failed first send leaves the text in BOTH the composer box and the retry outbox |
| 788 | PAN-2074 | XS | low | ok |  |  |  | research: evaluate ponytail (DietrichGebert/ponytail) for prompt compression and consider building in-house |
| 789 | PAN-6976 | XL | medium | needs-refinement | ✓ |  |  | Epic wishlist: zero-setup open models (hardware fit, managed runtimes, every harness and machine); contains PAN-1643/4248/4275/6563. |
| 790 | PAN-5487 | XS | low | ok |  |  | xbrief-planning (0.50) | pan scope --help says it moves xBRIEF files; the code rewrites status fields in place. Reword 5 descriptions. |
| 791 | PAN-2006 | M | low | ok |  |  | pipeline-state (0.50) | Pipeline semantics lock-down: Definition of Ready, pickup gates (parked/vetoed/blocks-main), unblock override, and Run definition |
| 792 | PAN-5550 | XS | low | ok |  |  | reload-deploy (0.50) | pan reload --force is a no-op and help plus core-commands.mdx still claim a deploy-window bypass; remove or define it. |
| 793 | PAN-2005 | M | low | ok |  |  | backlog-sequencer (0.50), flywheel (0.50), xbrief-planning (0.50) | Backlog Sequencer: Pickup Forecast |
| 794 | PAN-2002 | XS | low | ok |  |  | desktop-app (0.50) | [HUMAN-ONLY] Sign & notarize the macOS desktop build (Apple Developer ID) |
| 795 | PAN-1958 | M | low | ok |  |  |  | Source-tagged programmatic delivery into pi conversation agents (extension sendUserMessage + input.source) |
| 796 | PAN-1907 | M | low | ok |  |  |  | Generalize ToS gate: block ALL non-Claude-Code harnesses from Anthropic-subscription models; gray out + non-selectable + validate every… |
| 797 | PAN-1782 | M | low | ok |  |  | conversation-runtime (0.50) | Handoff forks stall at "Injecting…" then die on double 300s summary timeout |
| 798 | PAN-1646 | M | low | ok |  |  |  | Rabbit-hole drift detection and lift-to-new-conversation |
| 799 | PAN-1643 | M | low | ok |  |  | codex-runtime (0.50), local-models (0.50), model-catalog (0.50) | Extend local Ollama support to Codex + Claude Code harnesses and dashboard model picker |
| 800 | PAN-1592 | M | low | ok |  |  | composer-chat (0.50), terminal-delivery (0.50), workspace-docker (0.50) | Composer: make ephemeral composer state reload-durable (pasted images + unsent/failed message text) |
| 801 | PAN-1581 | M | low | ok |  |  | conversation-runtime (0.50), flywheel (0.50), review-pipeline (0.50) | Duplicate skills in picker: code-review collides with official plugin; beads/pan-flywheel/pan-handoff doubled across project+user sync |
| 802 | PAN-1533 | M | low | ok |  |  |  | Fork-into-worktree from conversation branch chip |
| 803 | PAN-1483 | XS | low | ok |  |  | skills (0.50) | Distinguish general-use skills from Panopticon-only dev skills in pan sync |
| 804 | PAN-1482 | M | low | ok |  |  |  | Token spend report should aggregate data from repo, not just local machine |
| 805 | PAN-1481 | M | low | ok |  |  | costs (0.50) | Add cost-event telemetry for Caveman token savings |
| 806 | PAN-1356 | M | low | ok |  |  | memory (0.50) | Extend the memory Observation pipeline to ad-hoc conversations |
| 807 | PAN-1242 | M | low | ok |  |  |  | Create a new issue directly from a kanban column |
| 808 | PAN-1222 | M | low | ok |  |  |  | Project-templated DB lifecycle: auxiliary databases + seed refresh from prod |
| 809 | PAN-1208 | M | low | ok |  |  | spanning-members (0.50) | Polyrepo: support non-feature 'main' workspaces alongside feature-* |
| 810 | PAN-4298 | XL | low | needs-refinement |  |  | anywhere-account (0.50), remote-fly (0.50) | Anywhere paid tier: run agents on hosted Fly capacity; tenant isolation, credentials, metering open; PAN-1676 unbuilt |
| 811 | PAN-1152 | XS | low | ok |  |  | workspace-docker (0.50) | Remove PANOPTICON_DEV env-var persistence |
| 812 | PAN-1123 | XS | low | needs-refinement |  |  |  | Channels delivery: surface failures, add a fallback. PAN-8474 and PAN-8520 remove Channels; close it after them. |
| 813 | PAN-1121 | M | low | ok |  |  |  | Context bloat: agents receive oversized prompts that exceed tool limits and force immediate compaction |
| 814 | PAN-4248 | L | medium | ok |  |  | local-models (0.50) | List, pull and delete local Ollama models (size, store, in-use) in CLI, dashboard and doctor; PAN-1641 sidecar has merged. |
| 815 | PAN-1117 | M | low | ok |  |  | memory (0.50) | Memory: pinned docs (long-form doc chunking + retrieval) |
| 816 | PAN-1116 | M | low | ok |  |  | memory (0.50) | Memory: cross-project search mode |
| 817 | PAN-1065 | M | low | ok |  |  |  | Validate issueId at every shell-string interpolation site (defense in depth) |
| 818 | PAN-6563 | M | low | ok |  |  | local-models (0.50) | Basalt (Blackwell local inference) as a provider beside Ollama; live check needs Blackwell hardware the host lacks. |
| 819 | PAN-3971 | L | low | ok |  |  | backlog-sequencer (0.50) | Overdeck-native artifact pages (pan artifact publish + state door + dashboard listing); body says backlog only, Claude artifacts work today |
| 820 | PAN-3823 | XS | low | needs-refinement |  |  |  | Image-only report titled "pan sync issue"; needs the command, output text, and expected behavior |
| 821 | PAN-1049 | M | low | needs-refinement |  |  | desktop-app (0.50) | Spike: evaluate Tauri v2 desktop shell |
| 822 | PAN-984 | XS | low | needs-refinement |  |  | mcp-surface (0.50) | Evaluate context-mode MCP server as session continuity + search layer |
| 823 | PAN-5431 | XS | low | ok |  |  |  | CodeRabbit minor follow-up on PR #5429 (PAN-5424): RELEASING.md direct vs transitive deps wording; native path in a test assertion. |
| 824 | PAN-5629 | XS | low | ok |  |  | order-books (0.50) | 3 Minor CodeRabbit findings on merged PAN-5599 PR #5627: order-book docs wording and a post-backfill detail snapshot. |
| 825 | PAN-6188 | XS | low | ok |  |  | reload-deploy (0.50) | 1 Minor CodeRabbit doc finding on merged PAN-6182 PR #6186: asset-recovery note says blob: failures never reload; fix wording. |
| 826 | PAN-7136 | XS | low | ok |  |  |  | 2 Minor CodeRabbit findings on merged PAN-6953 PR #7113, both in the conversation-tree mockup source, not product code. |
| 827 | PAN-7985 | XS | low | ok |  |  |  | 1 Minor CodeRabbit doc finding on merged PAN-7813 PR #7979: say that runs moved to the same instant merge. |
| 828 | PAN-8012 | XS | low | ok |  |  | mobile-app (0.70) | 1 Minor CodeRabbit finding on merged PAN-7975 PR #8009: keyboard navigation in the phone app's theme picker. |
| 829 | PAN-8443 | XS | low | ok |  |  |  | 1 Minor CodeRabbit finding on merged PAN-7927 PR #8425: one exclusion in the accessibility report needs evidence. |
| 830 | PAN-6408 | XS | low | ok |  |  |  | 1 Minor CodeRabbit finding on merged PAN-6385 PR #6406: ConversationHeader query key needs one failure contract; fix or close. |
| 831 | PAN-962 | M | low | needs-refinement |  |  | xbrief-planning (0.50) | Post-PAN-946: vBRIEF lifecycle follow-up plan |
| 832 | PAN-5365 | S | low | needs-refinement |  |  | mcp-surface (0.50) | MCP memory_add gains a source param now that PAN-5360 shipped; the supersedes-on-agent-surface decision is still open. |
| 833 | PAN-908 | M | low | ok |  |  |  | PAN-908: Make work-agent spawn limits configurable and overridable |
| 834 | PAN-898 | M | low | ok |  |  |  | Dashboard polling and WebSocket efficiency: remaining audit findings |
| 835 | PAN-853 | L | low | needs-refinement |  |  |  | Evaluate terminal-bench@2.0 custom agent harnesses for Panopticon integration |
| 836 | PAN-4347 | S | low | ok |  |  |  | pan done appends continue.json decisions to the PR body so significant decisions outlive the workspace |
| 837 | PAN-797 | M | low | needs-refinement |  |  | costs (0.50) | Cost display: cache write tokens not shown separately; investigate Claude Code discrepancy |
| 838 | PAN-6568 | S | low | ok |  |  | okf-knowledge (0.50) | okf viewer "Referenced from" list from references/inbound.yaml; blocked until eltmon/okf#14 defines the file format. |
| 839 | PAN-4275 | S | low | ok |  |  | local-models (0.50) | Prove a local Ollama model can finish a real work-agent task; gemma4:12b made zero tool calls. PAN-1641 has merged. |
| 840 | PAN-2836 | M | low | needs-refinement |  |  | okf-knowledge (0.50) | Placement presets now belong on eltmon/okf#4 after the OKF v0.2 redesign; migrate verb collides; re-scope or move upstream |
| 841 | PAN-790 | L | low | ok |  |  |  | PAN-789: Eliminate remaining TanStack Query polling |
| 842 | PAN-786 | M | low | ok |  |  | xbrief-planning (0.50) | Post planning Q\&A answers as issue comment |
| 843 | PAN-773 | XS | low | ok |  |  |  | Design prompt-style overlays with model hierarchy and scoped toggles |
| 844 | PAN-772 | M | low | stale |  |  | terminal-delivery (0.50) | Auto-resume ladder paths it names are gone; terminal-stack consistency now means the Herdr/tmux contract in TERMINAL-BACKENDS.md |
| 845 | PAN-769 | M | low | stale |  | PAN-750 | review-pipeline (0.50) | Phase-transition history no longer accumulates in a record; a churn metric would be rebuilt from PR review cycles or the pipeline journal |
| 846 | PAN-765 | M | low | ok |  |  | costs (0.50) | Preserve trailing zeros in cost displays |
| 847 | PAN-4425 | M | low | ok |  |  | deft-sageox (0.50) | Deft fork work in eltmon/directive (env off switch, external-orchestrator mode); outside the overdeck pipeline |
| 848 | PAN-750 | L | low | ok |  |  |  | Complete Metrics Page Redesign |
| 849 | PAN-735 | M | low | ok |  |  | review-pipeline (0.50) | Settings page: review and configure overridden subagent model files |
| 850 | PAN-730 | M | low | ok |  |  |  | Add provider account telemetry for credits, balances, and usage |
| 851 | PAN-701 | XS | low | ok |  |  | model-catalog (0.50) | Quick-Create conversation via keystroke using Conversations-page default model |
| 852 | PAN-663 | XS | low | ok |  |  | workspace-docker (0.50) | Workspace frontend containers not auto-started for panopticon-cli self-hosted workspaces |
| 853 | PAN-622 | M | low | ok |  |  |  | YAML workflow DAGs: custom per-project pipeline definitions |
| 854 | PAN-623 | M | low | ok |  |  | connect-integrations (0.50), github-api (0.50) | Multi-channel workflow triggers: Slack, Discord, Telegram, GitHub webhooks |
| 855 | PAN-591 | XS | low | ok |  |  |  | Integrate Karpathy LLM guidelines into all Panopticon CLAUDE.md templates |
| 856 | PAN-568 | M | low | ok |  |  | terminal-delivery (0.50) | Kanban: Show workspace and tmux session counts in stats |
| 857 | PAN-461 | M | low | ok |  |  | post-merge-closeout (0.50) | Deep-wipe multi-step progress dialog |
| 858 | PAN-2346 | XS | low | ok |  |  |  | docs: refresh AGENT_TYPES_INDEX.md to the post-Cut taxonomy in ROLES.md (xBRIEF items, foreman, conv-flywheel, worker role). |
| 859 | PAN-2345 | XS | low | ok |  |  |  | docs: rewrite pan-done.md against done.ts + done-preflight.ts; fix continue path; point MERGE link at MERGE-WORKFLOW.md. |
| 860 | PAN-2344 | XS | low | needs-refinement |  |  |  | docs: rewrite KANBAN-MODEL.md for the current pipeline; relabeled needs-rescope, so scope must be restated before work. |
| 861 | PAN-2343 | XS | low | ok |  |  |  | docs: rewrite MISSION-CONTROL.md: state label from deriveStateLabel, membership, liveness.ts; review_status table is gone. |
| 862 | PAN-2071 | XS | low | ok |  |  | agent-hooks (0.50) | docs: add user-facing page for the Hooks system |
| 863 | PAN-2068 | XS | low | ok |  |  |  | docs: add user-facing page for Caveman (agent output compression) |
| 864 | PAN-2067 | XS | low | ok |  |  |  | docs: add user-facing page for RTK (Bash output compression) |
| 865 | PAN-1684 | XS | low | ok |  |  |  | build full marketing kit + plan (SEO, video list, channels) from MARKETING.md seed |
| 866 | PAN-1683 | XS | low | ok |  |  | swarm-strike (0.50) | docs: canonical agent session-prefix registry + reconcile role taxonomy (ROLES.md/AGENT_TYPES_INDEX/CLAUDE.md) |
| 867 | PAN-1474 | M | low | ok |  |  |  | Add ACKNOWLEDGEMENTS doc |
| 868 | PAN-1469 | M | low | ok |  |  | review-pipeline (0.50) | End-to-end review and consolidation of all project documentation |
| 869 | PAN-674 | XS | low | ok |  |  |  | docs: add glossary of Panopticon domain terms |
| 870 | PAN-106 | M | high | stale |  |  | costs (0.50) | Cost prediction/estimation for in-progress work |
| 871 | PAN-262 | M | high | stale |  |  | post-merge-closeout (0.50) | Refactor post-merge lifecycle into composable, idempotent operations |
| 872 | PAN-176 | M | high | stale |  |  | agent-hooks (0.50) | PAN-176: Hook-enforced delegation guardrails for specialist agents |
| 873 | PAN-304 | S | medium | stale |  |  |  | closeLinearDirect returns stepOk even when state update never happens |
| 874 | PAN-244 | S | medium | needs-refinement |  |  | post-merge-closeout (0.50) | Reopened: deep-wipe now removes worktree and branches; only a rare fallback path skips the prune. Narrow scope to that path. |
| 875 | PAN-4332 | M | low | ok |  |  | conversation-runtime (0.50) | Interop: continue t3code sessions in Overdeck and back via native transcripts; PAN-2609 Phase A has closed |
| 876 | PAN-113 | S | medium | stale |  |  |  | Dashboard 'Start Agent' returns success before verifying agent actually started |
| 877 | PAN-49 | XS | medium | stale |  |  |  | Fix CloisterService tests that require real runtime |
| 878 | PAN-294 | M | medium | stale |  |  |  | Surface module initialization errors as system-level, not per-issue |
| 879 | PAN-277 | M | medium | stale |  |  |  | Session reasoning capture & collaborative PRD refinement |
| 880 | PAN-255 | M | medium | stale |  |  | mcp-surface (0.50) | Agents lack awareness of MCP tools |
| 881 | PAN-252 | XS | medium | stale |  |  |  | Disable Sync with Main button when workspace is up to date |
| 882 | PAN-243 | M | medium | stale |  |  |  | Audit dashboard actions: ensure all are available via CLI |
| 883 | PAN-54 | L | medium | stale |  |  |  | e2e command for full workflow integration test |
| 884 | PAN-37 | M | medium | stale |  |  | merge-door (0.50) | Support external PR selection for merge-agent |
| 885 | PAN-2775 | S | low | needs-refinement |  |  | agent-liveness (0.50), flywheel (0.50), reload-deploy (0.50) | Stale: targets boot-correlated reaping (boot reconciliation) deleted by the PAN-3917 cut (ca15def); re-triage or close |
| 886 | PAN-5033 | XS | medium | ok |  |  | agent-hooks (0.50), bots (0.50) | OpenClaw Connect a bot snippet omits hooks.allowConversationAccess, so the needs-you summary stays off with no message. |
| 887 | PAN-3505 | XS | low | needs-refinement |  |  | flywheel (0.50) | Stale: targets the flywheel state write door deleted by the PAN-3917 cut (ca15def); re-triage or close |
| 888 | PAN-5065 | L | medium | ok |  |  | agent-isolation (0.50) | Opt-in mode where a project's agents and gates stop seeing ~/.overdeck.env keys the project did not list. |
| 889 | PAN-3321 | XS | low | stale |  |  |  | Stale: targets pan unstick deleted by the PAN-3917 cut (ca15def); re-triage or close |
| 890 | PAN-299 | M | low | stale |  |  |  | Granular session state persistence across context compaction |
| 891 | PAN-298 | M | low | stale |  |  |  | Auto-detect package manager and runtime in workspace setup |
| 892 | PAN-297 | M | low | stale |  |  | agent-hooks (0.50) | Workspace templates: pre/post tool hooks for auto-format, typecheck, lint |
| 893 | PAN-271 | M | low | stale |  |  |  | Auto-assign Linear project from project config when creating issues |
| 894 | PAN-228 | M | low | stale |  |  |  | Shift-left post-edit diagnostics |
| 895 | PAN-227 | M | low | stale |  |  |  | Phase gate validation |
| 896 | PAN-198 | M | low | stale |  |  |  | Structured audit trail for agent actions |
| 897 | PAN-190 | M | low | stale |  |  | review-pipeline (0.50) | PAN-190: Specialized reviewer prompts (industry best-practice checklists) |
| 898 | PAN-55 | M | low | stale |  |  | costs (0.50) | Track specialist costs with time period filtering |
| 899 | PAN-44 | M | low | stale |  |  | xbrief-planning (0.50) | Planning should fetch ALL issue context: comments, attachments, linked issues, discussions |
| 900 | PAN-5449 | M | low | ok |  |  | deft-sageox (0.50) | Unblocked: PAN-4590 sast gate merged. A skipped sast scan renders as a green pass; add skipped state + findings list. |
| 901 | PAN-5434 | M | low | ok |  |  | agent-hooks (0.50), codex-runtime (0.50), workspace-docker (0.50) | Codex apply_patch post-edit Semgrep scan; needs a hooks.json composer shared with SageOx. PAN-4591 merged; live Codex probe first. |
| 902 | PAN-5453 | M | low | ok |  |  | anywhere-account (0.50) | One-time $3 Creem 'Extra 50 GB relay' product, per-account relayCapBytes and a live entitlement push to connect. Billing landed. |
| 903 | PAN-5029 | M | medium | needs-refinement |  |  | bots (0.50), mcp-surface (0.50) | Grok Build Tailscale reach can't work: pan mcp serve verifies tokens only against its own machine. Needs a design choice. |
| 904 | PAN-4851 | S | low | needs-refinement |  |  | deft-sageox (0.50), review-pipeline (0.50) | Open question: opt-in Overdeck reviewer for Deft-pipeline issues; operator says low priority, do not plan or start without them |
| 905 | PAN-5207 | L | low | needs-refinement |  | PAN-5202 | bots (0.50), tts-voice (0.50) | Parked by the operator: Flux meeting bots for Zoom, Teams, Meet, Slack as a paid integration. Do not start. |
| 906 | PAN-5456 | M | low | needs-refinement |  |  | anywhere-account (0.50), session-vault (0.50) | +100 GB hosted vault add-on; billing model (Creem per-unit vs variants) undecided. PAN-4297 is closed. |
| 907 | PAN-5444 | XS | low | ok |  |  | agent-hooks (0.50), agent-isolation (0.50), workspace-docker (0.50) | Two Minor CodeRabbit findings left on merged PR #5443: semgrep repo rules resolve from event cwd; hook tests not isolated from Docker. |
| 908 | PAN-5405 | S | medium | ok |  |  |  | CodeRabbit follow-up on PR #5403: changes-query refetch after turns, Send menu keyboard/scheduling guard, tab-menu focus. |
| 909 | PAN-2423 | XS | low | stale |  |  | workspace-docker (0.50) | Likely fixed: rebuild now uses the PAN-3049 resolver (docker.ts:181) and reap has no hardcoded prefix; confirm and close. |

## Rationale detail

### PAN-7941 (rank 1)

New epic, pinned behind the issues already pinned because its planning runs. Its value is that of its children: a phone app that is useful for a whole work session, with a dependable connection first.

### PAN-8111 (rank 2)

New issue, pinned with the other pipeline work. It is a reproduced fault in message delivery that submits unrelated operator text, though how often it happens live is unknown.

### PAN-8203 (rank 3)

New epic, pinned because it is in the pipeline. Ten children; PAN-8204 goes first, then the A2A client and the capability tags. It reuses the identity and approval rules of PAN-8185.

### PAN-8572 (rank 4)

New issue, pinned because it is in the pipeline. The next release waits for it: about 50 merges have no evidence row, and one statement on sent messages is no longer true. New words need the yes of the operator.

### PAN-8565 (rank 5)

New issue, pinned because it is in the pipeline. The operator asked for it as soon as possible. It is in review; PAN-8566 and PAN-8570 continue from it.

### PAN-8573 (rank 6)

New issue, pinned because it is in the pipeline. It is reproduced and the cause is named. The slow answer of the sequence route also affects every other reader of it.

### PAN-8567 (rank 7)

New issue, pinned because it is in the pipeline. The operator reported it. The phone hides both the model and the hand-off, although its access seems to allow the change.

### PAN-8568 (rank 8)

New issue, pinned because it is in the pipeline. PAN-8340 repaired the conversation page; pairing, browser and time-lapse fields still trap the reader in a zoomed page.

### PAN-8555 (rank 9)

New issue, pinned because it is in the pipeline. It is merged and waits for its check on main. The fault touched 75 lines in every theme.

### PAN-8557 (rank 10)

New issue, pinned because it is in the pipeline. It is merged and waits for its check on main. The failure turned an unrelated branch red.

### PAN-8574 (rank 11)

New issue, pinned because it is in the pipeline. A large new feature with a full written plan. It comes first in its series, because all other parts use its storage and permissions.

### PAN-8575 (rank 12)

New issue, pinned because it is in the pipeline. It gives the Library its use for agents. It reads the catalog and the permissions of PAN-8574, so it cannot be built before it.

### PAN-8196 (rank 13)

New issue, pinned because it is in the pipeline. The plan is ready and implementation is scheduled through the order book. It runs only on the assigned machine and has limits per platform.

### PAN-8577 (rank 14)

New issue, pinned because it is in the pipeline. It needs the shelves of PAN-8574 only. The body says that it can go on beside PAN-8575, so the shared zone is only a suggestion for these two.

### PAN-8576 (rank 15)

New issue, pinned because it is in the pipeline. It stores the reference format that PAN-8575 defines, and it changes the format and the checks of memory facts.

### PAN-8578 (rank 16)

New issue, pinned because it is in the pipeline. Documentation only. Every step must be checked against the four finished parts, so it cannot land before them.

### PAN-7156 (rank 17)

New substrate-improvement issue, placed with the critical blockers: on 2026-12-23 background agent work made the operator's workstation unusable and forced a reboot, which stops every agent as well as the operator. The memory governor never held anything back because about 17 GB was still available, and CPU pressure only warns. It overlaps PAN-3314 (one cgroup holds every agent), so plan the systemd slice layout for both together. It also changes when gates may start, so it shares the verification-gates zone with the other gate-queue issues; PAN-7146 has now landed. PAN-7155 was one cause of the load but does not have to land first. The issue asks for a supervised handoff because this is governor code.

### PAN-7436 (rank 18)

Rank held. Its last three parts, PAN-7614, PAN-7623 and PAN-7640, are now closed. Quiet starts make 11 to 14 looks, below the limit of 20.

### PAN-5527 (rank 19)

Rank unchanged; PAN-5526 merged, so that dependency is removed and the remaining scope (resuming an interrupted promotion) can now be refined.

### PAN-6008 (rank 20)

New substrate-improvement bug with a concrete incident: two handoff reports never reached the Flywheel because delivery was refused during a permission dialog and never retried. Lost agent-to-agent messages stall the pipeline silently, so it ranks with the other high delivery-reliability fixes; the fix sites are named and the acceptance tests are clear.

### PAN-6012 (rank 21)

New bug found by the PAN-5960 smoke test: a failed kickoff counts as delivered and remote liveness reads the local backend, so a paid Fly machine idled 16 hours unnoticed. It wastes money silently and blocks remote work, so it ranks with the other start/hand-off strand bugs; it shares the echo-confirm 502 root with PAN-3560.

### PAN-6077 (rank 22)

Dependency PAN-5986 merged (#6074), so this security follow-up is now unblocked; rank kept at 16. Any agent token can read every pending request, and a tampered conversation row could redirect a delivered file.

### PAN-6099 (rank 23)

New substrate safety bug seen in the PAN-5754 isolation test: a non-/tmp test OVERDECK_HOME without a socket override pinned HOME on the shared tmux server, the PAN-3673 class the earlier guard missed. Small, well-specified fix with a stated test, so it joins the high tier beside other substrate follow-ups.

### PAN-7907 (rank 24)

New issue, placed beside PAN-6099 because it is the same leak between two homes: with a shared issue prefix, two dashboards overwrite each other's planning launcher. PAN-4453 is the Codex case of it.

### PAN-6123 (rank 25)

New issue: the isolation policy denies a path the browser host no longer uses, so isolated agents can read the real profile directory, which holds session cookies; the fix is a one-constant change with a test, so it ranks with the other small high-value substrate fixes.

### PAN-6125 (rank 26)

New issue from the PAN-6110 hotfix review: a symlink-following hook install and leftover transient git-dir placeholders can break host git, and item 2 is the open design question of PAN-6002, so this ranks just above it in the substrate band.

### PAN-6335 (rank 27)

New follow-up from #6314: the confirmation step is already live, and if Android blocks the gestureless external-scheme hand-off then native app sign-in is broken today, so it ranks with the top security follow-ups despite being a one-off verification.

### PAN-6543 (rank 28)

New follow-up on the just-merged multi-tenant ACL work; several Major findings touch access enforcement (member streams that outlive membership, connections left open when token persistence fails), so it ranks beside other merged-PR CodeRabbit follow-ups in the high tier. Each finding is either fixed or closed with a reason.

### PAN-5833 (rank 29)

New follow-up to PAN-5803, which merged before its CodeRabbit review was settled. Six findings are major correctness bugs in substrate recovery code (a stop during startup can block later Resume all runs, boot recovery can replace a newer Herdr incident, a vanishing pause-state file aborts the boot scan), so it ranks directly after its parent.

### PAN-5381 (rank 30)

Rank held; PAN-7548 closed, so the pull request sync is done and main caches each project root for 30 s (PAN-5812). What remains is to check loadIssueStatesForProject for repeated work and to take a fresh profile against the 2 percent target.

### PAN-7857 (rank 31)

Rank held, score a little higher: four more advisories came with PAN-8067, so six exceptions now end on the same day. 1.5.0 is too young before 2027-01-03 18:29 UTC.

### PAN-5913 (rank 32)

New. MIN-1201 left an open merge attempt in its journal because the no-changes-only exit is refused by the lifecycle's merged-evidence check. The body leaves open what that exit should journal, so it needs that decision before work starts.

### PAN-8041 (rank 33)

New substrate issue, placed beside the other pan task done fault PAN-6423. Every issue needs a plan with closed items, so each supervised conversation outside the workspace meets it; the way around is to call an internal function.

### PAN-6009 (rank 34)

New substrate follow-up to the just-merged PAN-5995; ranked high by the substrate label floor but below PAN-5995's old slot at 16 because the review states none of the three items blocks and git and the database stay consistent in every case. It sits beside PAN-6000, which touches the same UAT promote and reconciler code.

### PAN-5899 (rank 35)

New substrate-improvement follow-up from the review of PR #5861. Gap 1 means the /trigger route still refuses a follow-up PR that the request route accepts, so it ranks just behind PAN-5868 in the high tier despite its stated Low priority; each fix is small with named tests.

### PAN-6094 (rank 36)

New substrate bug from the PAN-6086 transcript scan: a missing price silently drops the whole usage row from events.jsonl and cost_events, so usage is lost, not just unpriced. Recording a null-cost row and re-pricing in pan cost backfill closes the data-loss path; it ranks with the other cost-path fixes (PAN-4544) behind the in-pipeline PAN-6090 archive loader.

### PAN-5969 (rank 37)

New substrate issue split out of PAN-5812: thousands of buffered heartbeats mean activity, waiting and model state are wrong exactly when the dashboard is loaded. Small, well-scoped fix with a measurable acceptance.

### PAN-5971 (rank 38)

Rank held, but little is left to build. The heartbeat hook on main skips the line when the session, model and path are unchanged and the last line is under 60 seconds old, which also keeps the activity signal for restart recovery. A long session still gains up to one line a minute, so decide whether that meets the acceptance text.

### PAN-6084 (rank 39)

Rank kept; its dependency PAN-6073 merged in PR #6081, so the prerequisites probe it optimizes now exists on main and the issue is unblocked.

### PAN-7169 (rank 40)

Rank held. PAN-7164 has merged, so the withRequestLimit helper, the lint and the baseline file this issue empties are on main and nothing holds it back. It removes the remaining places where the same hang can happen again. The change is mechanical and can be split, starting with the code the server runs in the background.

### PAN-7372 (rank 41)

Rank held among the follow-ups of PAN-7176. It is the largest known job before the first answer and grows with every agent ever started. PAN-7379 merged as #7400 and its plan (D6) leaves the session ids to this issue, because they come from other files and must be kept over a restart, so it can be planned now. Measure the lookup again on that build first.

### PAN-7102 (rank 42)

Rank kept now that PAN-6965 has merged: its order-book release fix and gate checks are on main, but they have no effect through this path, because the gates run only in the Deacon process, where the shared issue service never starts, so every release source is refused with labels-unavailable. It still needs a decision between supplying labels (with five safety gaps to settle) and deleting the path.

### PAN-6556 (rank 43)

New issue ranked with the other lane-lifecycle fixes (PAN-6258, PAN-6016) because leaked app-servers held about 11 GiB of RAM and squeezed quality-gate admission for every project; the body has clear acceptance checks and asks for supervised review.

### PAN-5970 (rank 44)

New substrate issue split out of PAN-5812: the first conversation-list request after a reload waits 3-29 s on a busy host. Well-scoped caching with call-count tests.

### PAN-6088 (rank 45)

New substrate-improvement follow-up to merged PAN-6066: a stop/start can run two reaper passes at once, and stalled-review recovery can dispatch reviewers on an issue being reaped. Six concrete items with file pointers; ranked with the other post-merge follow-ups.

### PAN-6210 (rank 46)

New follow-up to the just-merged PAN-6196 isolation docs and Settings section. Three Major findings are real defects (a settings save that can drop sibling config values, a UI that reports merged values the launcher does not use, and a docs claim that does not hold for Codex), so it ranks with the other isolation hardening items rather than with routine CodeRabbit tails.

### PAN-6504 (rank 47)

New issue: a verified one-function fix in src/lib/harness-resolve.ts (cache only positive results) that unblocks non-Claude harness spawns after install without a restart; ranked with other small high-value spawn and substrate fixes.

### PAN-8469 (rank 48)

New issue, placed beside the other setup faults. The recommended GitHub sign-in is not enough: one issue answers 503, and a bot's request to start work is refused. The body leaves open how the token is read and whose account writes comments.

### PAN-6016 (rank 49)

New substrate-improvement follow-up to merged PAN-5805; it is a self-contained list-refresh cost fix with clear tests, so it sits beside the related PAN-5970 list-rebuild cache work at the high tier.

### PAN-6332 (rank 50)

New defence-in-depth follow-up from #6314: an agent-controlled tab acting in the sign-in or OAuth flow could act for the operator, so it ranks beside the other isolation fence fixes from PAN-6231.

### PAN-6334 (rank 51)

New follow-up from #6314: unconfirmed sign-ins leave lasting account state (and open-signup admission), a correctness and abuse gap that sits with the other PAN-6231 audit fixes at rank 20.

### PAN-8109 (rank 52)

New issue, placed high because the saving is large for a small change. The relaunch of the Flywheel is a manual step at a quiet moment, right after a compaction.

### PAN-8108 (rank 53)

New issue, the largest avoidable cost that the token audit still finds. The size of the real saving is open: if half of the cut results need a second command, nothing is saved.

### PAN-6494 (rank 54)

New follow-up on a critical substrate performance fix. Two Major findings could bring back stale or failed lanes reads, so it ranks with the other high CodeRabbit follow-ups on merged substrate work.

### PAN-6539 (rank 55)

New follow-up to PAN-6514, whose PR #6537 merged with eight unsettled CodeRabbit findings; five are Major correctness gaps in the opt-in acceptance-evidence merge gate (the check is not bound to the artifact that merges, an unreadable newer receipt can restore an older pass, invalid-value formatting can disable enforcement, the policy is not resolved at the reviewed commit). The gate is opt-in so blast radius is limited, but a merge gate that can be silently bypassed undermines the verified-delivery campaign, so it ranks with other Major merge-path follow-ups such as PAN-6494.

### PAN-6499 (rank 56)

New auto-filed follow-up to the PAN-6461 cost-archive fix, which merged before its CodeRabbit review settled. One Major finding (first-write keys recorded against an unverified replacement) can still drop or double-count cost events, so it sits beside its parent; the four Minor findings keep it small.

### PAN-8305 (rank 57)

New issue, placed with the follow-ups that hold Major findings. PAN-8188 promises each person a private Home, so a possible disclosure in the conversation list should be checked before more bot work builds on it.

### PAN-8527 (rank 58)

New issue, placed with the follow-ups that hold Major findings. PAN-8477 lets a person in a chat ask for work, so a possible bypass of that permission must be confirmed or closed with a reason.

### PAN-8396 (rank 59)

New issue, placed after PAN-8305, which also reports a possible access fault in the managed bots. Check the authorization finding on the cost route first, then the findings that let a bot spend past its budget.

### PAN-8513 (rank 60)

New issue, placed beside PAN-7395. PAN-8511 only raised the limit, so real failures are slower to report and each spec still waits for a slow first page. The body has measurements and names the routes.

### PAN-8403 (rank 61)

New issue, placed with the follow-ups that hold Major findings. The start and cancel faults can leave workers running without control. Two Minor findings report possible disclosure of data in the playbook route and parser.

### PAN-6502 (rank 62)

New CodeRabbit follow-up on the merged PAN-6483 git-storm fix. Most findings concern the new git-dir-fs fast path, where a fingerprint that misses upstream or remote refs can serve stale branch data, so it sits with the other substrate follow-ups such as PAN-6494.

### PAN-4675 (rank 63)

New this pass. addLabel in merge-agent.ts uses Effect.promise, so one gh network timeout becomes a defect that skips pausing agents and stopping the stack, and the merge door then refuses re-runs with Already merged. PAN-4299 is stuck half-closed right now, and pan close refuses on DoD row 5. Substrate bug with clear AC, so it slots into the free rank 19 beside the other merge and close-out fixes; it overlaps PAN-3557 (label retry), and fixing either should consult the other.

### PAN-4705 (rank 64)

New since the prior pass. A latent race in the PAN-4546 admission test fails whole CI shards with an unhandled ENOENT on PRs that never touch it (seen on #4703), costing verification attempts pipeline-wide. It sits beside PAN-4680, the sibling flake fix, because both keep CI verification honest; the fix is small and scoped to one test file or publishExclusive.

### PAN-8531 (rank 65)

New issue, placed after the records of flaky tests. CI does not run these specs, so main stays green, but the toast over a dialog is a real fault for a person on a phone.

### PAN-7395 (rank 66)

Rank held. The slowest e2e shard went from 851 to 972 seconds, and the lint job for Effect is now over its budget too. PAN-8513 takes some seconds from each spec that starts a dashboard.

### PAN-8544 (rank 67)

Rank held. PAN-8540, which names the same run, is closed, so nothing holds this record back and there may be nothing left to build.

### PAN-8266 (rank 68)

Rank held. PAN-8521 explained run 53255188299 and is closed, so this record can close if the job does not fail again.

### PAN-8561 (rank 69)

New issue, placed after the other browser test tickets. Nothing fails, but every pull request waits for this part, which PAN-7395 already names as over its budget.

### PAN-6093 (rank 70)

New substrate scope-leak issue: the read:costs restriction is bypassed by cost fields on the event stream, and PAN-832 (#6092) adds another. The fix is small once the policy is chosen, but the issue leaves allow-vs-redact open, so it stays needs-refinement and sits just below the PAN-6077 token-scope follow-up.

### PAN-8119 (rank 71)

New issue. Found by the memory review PAN-8110. It ignores an opt-out for transcript data, so it goes beside the other data exposure repairs.

### PAN-8116 (rank 72)

New issue. Found by the memory review PAN-8110. The logs keep private prompt text without a time limit, so it goes beside the other data exposure repairs.

### PAN-8223 (rank 73)

Rank held. PAN-8156 has merged, so nothing is left before it. The review at Creem, the live key and each deploy are the operator's, so an agent can only prepare most steps.

### PAN-6117 (rank 74)

Rank held. PAN-7338 (#7350) now writes one line per gate with its wait and run time to a separate gate log, so queue tuning can already be measured. What is left is small: the same two numbers in the verification result, its artifact and the worker log.

### PAN-6301 (rank 75)

New PAN-6231 follow-up with a substrate label, so the high floor applies. It is explicitly non-blocking and isolation is off by default, so it sits in the small-hardening band at 24 rather than beside the audit findings at 20.

### PAN-6302 (rank 76)

New PAN-6231 follow-up with a substrate label; a one-pattern tightening that is non-blocking, so it joins the small-hardening band at 24.

### PAN-7539 (rank 77)

New follow-up issue, placed above the other single-Major follow-ups because the finding is on the path of the first page. On main, a browser without a session holds both bundle reads until the mint settles, and that wait has no limit of its own. Check whether the mint request can hang, then bound it. The other two findings are Minor.

### PAN-8375 (rank 78)

New issue, placed beside PAN-7539, which also has one Major finding. It concerns answers that start a stopped conversation. The finding about answers at the same time overlaps PAN-8376, which is merged, so check that one first.

### PAN-6586 (rank 79)

Rank unchanged; its dependency PAN-6580 merged (PR #6590) on 2026-12-14, so the dependsOn link was removed. New follow-up of PAN-6580. Sleep-then-assert waits pass only when the sleep is long enough, so they are the direct cause of the CI flakes that redden unrelated PRs; ranked beside PAN-6561, the same flake class. Needs the eventually() helper and wall-clock ratchet PAN-6580 adds.

### PAN-6561 (rank 80)

New issue. A flaky CI test fails unrelated PRs (seen on #6555 shard 2/4), which stalls the merge pipeline, so it ranks with the other quality-gate-admission test hardening (PAN-4705) near the top; the fix is a small change to the drive budget or to fake-time-only admission in one test file.


<!-- machine-readable; do not hand-edit below this line -->

```json
{
  "version": 2,
  "project": "overdeck",
  "generatedAt": "2027-01-02T14:51:00.000Z",
  "model": "claude-opus-5-6",
  "pass": "incremental",
  "openCount": 909,
  "zones": [
    {
      "id": "accessibility",
      "title": "Accessibility baseline, theme colors and base styles",
      "paths": [
        "scripts/a11y-baseline.txt",
        "eslint-a11y-allowlist.json",
        "src/dashboard/frontend/src/index.css",
        "src/dashboard/frontend/src/themes/**"
      ],
      "source": "ai-inferred"
    },
    {
      "id": "acp-harness",
      "title": "ACP harness and agent adapters",
      "paths": [
        "src/lib/acp/**",
        "packages/effect-acp/**"
      ],
      "source": "ai-inferred"
    },
    {
      "id": "agent-hooks",
      "title": "Harness hooks and heartbeats",
      "paths": [
        "src/lib/hooks.ts",
        "src/lib/claude-hooks-*.ts"
      ],
      "source": "ai-inferred"
    },
    {
      "id": "agent-isolation",
      "title": "Agent isolation fence and sandbox",
      "paths": [
        "src/lib/agent-isolation/**",
        "src/dashboard/server/isolated-agent-fence.ts",
        "src/dashboard/server/isolated-peer.ts"
      ],
      "source": "ai-inferred"
    },
    {
      "id": "agent-liveness",
      "title": "Agent liveness, spawn and Deacon recovery",
      "paths": [
        "src/lib/agents/liveness.ts",
        "src/lib/agents/spawn*.ts",
        "src/lib/cloister/deacon*.ts",
        "src/lib/work-agent-lifecycle.ts"
      ],
      "source": "ai-inferred"
    },
    {
      "id": "anywhere-account",
      "title": "Overdeck Anywhere, account and relay services",
      "paths": [
        "src/lib/anywhere/**",
        "services/account/**"
      ],
      "source": "ai-inferred"
    },
    {
      "id": "approval-gate",
      "title": "To approve: gate for messages of other people",
      "paths": [
        "src/dashboard/server/services/approval-gate*.ts",
        "src/dashboard/server/routes/to-approve.ts",
        "src/dashboard/frontend/src/components/toApprove/**",
        "src/dashboard/frontend/src/lib/toApprove.ts"
      ],
      "source": "ai-inferred"
    },
    {
      "id": "backlog-sequencer",
      "title": "Backlog sequencer and sequence write door",
      "paths": [
        "src/lib/backlog/**",
        "src/dashboard/frontend/src/pages/BacklogSequencerPage.tsx",
        "src/dashboard/frontend/src/components/backlog/**"
      ],
      "source": "ai-inferred"
    },
    {
      "id": "bots",
      "title": "Hosted bots and bot tasks",
      "paths": [
        "src/lib/bot-tasks/**",
        "src/dashboard/frontend/src/components/bots/**"
      ],
      "source": "ai-inferred"
    },
    {
      "id": "browser-host",
      "title": "Browser host and browser pane",
      "paths": [
        "src/lib/browser/tab-control.ts",
        "src/lib/browser/session-control.ts",
        "src/dashboard/frontend/src/components/Stage/panes/browser/BrowserStreamView.tsx",
        "src/dashboard/frontend/src/components/Stage/panes/browser/BrowserControlStrip.tsx",
        "src/dashboard/frontend/src/lib/browserStream.ts",
        "src/dashboard/server/ws-browser*.ts"
      ],
      "source": "ai-inferred"
    },
    {
      "id": "ci-workflows",
      "title": "CI workflows",
      "paths": [
        ".github/workflows/**"
      ],
      "source": "ai-inferred"
    },
    {
      "id": "cliproxy",
      "title": "CLIProxy sidecar",
      "paths": [
        "src/lib/cliproxy*.ts"
      ],
      "source": "ai-inferred"
    },
    {
      "id": "codex-runtime",
      "title": "Codex runtime and app-server",
      "paths": [
        "src/lib/runtimes/codex.ts",
        "src/lib/codex/**",
        "src/lib/codex-auth.ts"
      ],
      "source": "ai-inferred"
    },
    {
      "id": "composer-chat",
      "title": "Composer and chat rendering",
      "paths": [
        "src/dashboard/frontend/src/components/chat/Composer*",
        "src/dashboard/frontend/src/components/chat/composer*"
      ],
      "source": "ai-inferred"
    },
    {
      "id": "connect-integrations",
      "title": "Slack, Linear and Jira integrations (connect Worker)",
      "paths": [
        "services/connect/**",
        "src/lib/integrations/**",
        "src/lib/triggers/**"
      ],
      "source": "ai-inferred"
    },
    {
      "id": "conversation-list",
      "title": "Conversation list, sidebar and palette",
      "paths": [
        "src/dashboard/frontend/src/components/CommandDeck/Conversation*.tsx",
        "src/dashboard/frontend/src/components/CommandDeck/conversation*",
        "src/dashboard/frontend/src/components/sidebar/**"
      ],
      "source": "ai-inferred"
    },
    {
      "id": "conversation-runtime",
      "title": "Conversation lifecycle (handoff, archive, resume, transcripts)",
      "paths": [
        "src/lib/conversations/handoff-paths.ts",
        "src/lib/conversations/summary-fork.ts",
        "src/lib/conversations/session-fork.ts",
        "src/lib/conversations/transcript-*.ts"
      ],
      "source": "ai-inferred"
    },
    {
      "id": "costs",
      "title": "Cost events, parsers and Costs page",
      "paths": [
        "src/lib/costs/**",
        "src/lib/cost-parsers/**",
        "src/lib/cost.ts",
        "src/dashboard/frontend/src/components/costs/**"
      ],
      "source": "ai-inferred"
    },
    {
      "id": "deft-sageox",
      "title": "Deft and SageOx integrations",
      "paths": [
        "src/lib/deft/**",
        "src/lib/sageox/**"
      ],
      "source": "ai-inferred"
    },
    {
      "id": "delegation",
      "title": "Workers, delegation and Agents Directory",
      "paths": [
        "src/lib/agents/worker/**",
        "src/lib/mcp/tools-delegate.ts",
        "src/dashboard/frontend/src/components/Agents/directory/**"
      ],
      "source": "ai-inferred"
    },
    {
      "id": "dependency-updates",
      "title": "Dependency versions and lock file",
      "paths": [
        "bun.lock",
        "package.json"
      ],
      "source": "ai-inferred"
    },
    {
      "id": "desktop-app",
      "title": "Desktop app",
      "paths": [
        "apps/desktop/**"
      ],
      "source": "ai-inferred"
    },
    {
      "id": "e2e-specs",
      "title": "Frontend Playwright specs and fixtures",
      "paths": [
        "src/dashboard/frontend/tests/**"
      ],
      "source": "ai-inferred"
    },
    {
      "id": "flywheel",
      "title": "Flywheel loop and page",
      "paths": [
        "src/lib/flywheel/**",
        "src/lib/cloister/flywheel*.ts",
        "src/dashboard/frontend/src/pages/FlywheelPage.tsx",
        "sync-sources/skills/pan-flywheel/**"
      ],
      "source": "ai-inferred"
    },
    {
      "id": "github-api",
      "title": "GitHub reads, webhooks and rate limits",
      "paths": [
        "src/lib/github-*.ts",
        "src/lib/github-state/**",
        "src/lib/github-quota/**",
        "src/lib/webhook-*.ts",
        "src/lib/smee.ts"
      ],
      "source": "ai-inferred"
    },
    {
      "id": "gitlab-forge",
      "title": "GitLab forge support",
      "paths": [
        "src/lib/forge-gitlab*.ts",
        "src/lib/gitlab-*.ts",
        "src/lib/forge.ts"
      ],
      "source": "ai-inferred"
    },
    {
      "id": "host-memory",
      "title": "Host memory sampling, governor and pressure patrol",
      "paths": [
        "src/lib/system-health/**",
        "src/lib/cloister/memory-governor.ts",
        "src/lib/cloister/memory-pressure-*.ts",
        "src/dashboard/server/services/proc-memory.ts"
      ],
      "source": "ai-inferred"
    },
    {
      "id": "issue-view",
      "title": "Issue view: drawer, full page and Simple page",
      "paths": [
        "src/dashboard/frontend/src/components/issue-detail/**",
        "src/dashboard/frontend/src/components/issue-view/**",
        "src/dashboard/frontend/src/components/drawer/**",
        "src/dashboard/frontend/src/components/simple/**",
        "src/dashboard/frontend/src/lib/simple/**"
      ],
      "source": "ai-inferred"
    },
    {
      "id": "lanes",
      "title": "Gauntlet lanes",
      "paths": [
        "src/lib/lanes/**"
      ],
      "source": "ai-inferred"
    },
    {
      "id": "left-column",
      "title": "Left column frame and Workspaces section",
      "paths": [
        "src/dashboard/frontend/src/components/frame/LeftColumn.tsx",
        "src/dashboard/frontend/src/components/frame/WorkspacesSection.tsx",
        "src/dashboard/frontend/src/components/frame/TicketWorkspacesList.tsx",
        "src/dashboard/frontend/src/components/frame/ticketWorkspaces.ts",
        "src/dashboard/frontend/src/components/frame/workspaceRows.ts",
        "src/dashboard/frontend/src/components/frame/columnDividers.tsx",
        "src/dashboard/frontend/src/components/frame/ConversationsSection.tsx",
        "src/dashboard/frontend/src/components/frame/IssuesSection.tsx"
      ],
      "source": "ai-inferred"
    },
    {
      "id": "library",
      "title": "Library catalog, bookshelves and citations",
      "paths": [
        "src/lib/library/**",
        "src/dashboard/server/routes/library.ts",
        "packages/contracts/src/library*.ts"
      ],
      "source": "ai-inferred"
    },
    {
      "id": "local-models",
      "title": "Local models (Ollama and other runtimes)",
      "paths": [
        "src/lib/ollama*.ts"
      ],
      "source": "ai-inferred"
    },
    {
      "id": "mcp-surface",
      "title": "Overdeck MCP server tools",
      "paths": [
        "src/lib/mcp/server.ts",
        "src/lib/mcp/tool.ts",
        "src/lib/mcp/tools-write.ts",
        "src/lib/mcp/tools-read.ts",
        "src/lib/mcp/public-mcp*.ts",
        "src/lib/mcp/oauth-*.ts"
      ],
      "source": "ai-inferred"
    },
    {
      "id": "memory",
      "title": "Memory facts, observations and injection",
      "paths": [
        "src/lib/memory/**"
      ],
      "source": "ai-inferred"
    },
    {
      "id": "merge-door",
      "title": "Merge door, merge train and UAT promote",
      "paths": [
        "src/lib/cloister/merge*.ts",
        "src/lib/merge-set.ts",
        "src/dashboard/server/routes/workspaces/merge-ops*.ts"
      ],
      "source": "ai-inferred"
    },
    {
      "id": "mobile-app",
      "title": "Phone app and phone components",
      "paths": [
        "apps/mobile/**",
        "src/dashboard/frontend/src/components/mobile/**"
      ],
      "source": "ai-inferred"
    },
    {
      "id": "model-catalog",
      "title": "Model catalog, capabilities and pickers",
      "paths": [
        "src/lib/model-*.ts",
        "src/lib/settings-model-catalog.ts",
        "src/lib/model-presets/**"
      ],
      "source": "ai-inferred"
    },
    {
      "id": "needs-you",
      "title": "Needs-you feed and cards",
      "paths": [
        "src/dashboard/server/routes/needs-you.ts",
        "src/dashboard/server/services/needs-you-*.ts",
        "src/dashboard/frontend/src/components/needsYou/**",
        "src/dashboard/frontend/src/components/activityFeed/needsYou.ts",
        "src/dashboard/frontend/src/lib/selectors/needsYou.ts"
      ],
      "source": "ai-inferred"
    },
    {
      "id": "okf-knowledge",
      "title": "OKF knowledge bundle integration",
      "paths": [
        "sync-sources/skills/okf/**",
        "scripts/vendor-okf-skill.sh"
      ],
      "source": "ai-inferred"
    },
    {
      "id": "order-books",
      "title": "Order books",
      "paths": [
        "src/lib/orders/**",
        "src/dashboard/frontend/src/components/orders/**",
        "src/dashboard/frontend/src/pages/OrderBookPage.tsx"
      ],
      "source": "ai-inferred"
    },
    {
      "id": "pipeline-state",
      "title": "Derived pipeline state and membership",
      "paths": [
        "src/lib/pipeline-membership*.ts",
        "src/lib/cloister/pipeline-journal.ts",
        "src/lib/status-review-model.ts"
      ],
      "source": "ai-inferred"
    },
    {
      "id": "plan-usage",
      "title": "Plan usage and usage-limit holds",
      "paths": [
        "src/lib/plan-usage/**",
        "src/lib/usage-limit-hold.ts",
        "src/dashboard/frontend/src/components/plan-usage/**"
      ],
      "source": "ai-inferred"
    },
    {
      "id": "post-merge-closeout",
      "title": "Post-merge lifecycle, close-out and reaper",
      "paths": [
        "src/lib/lifecycle/**",
        "src/lib/close-out.ts",
        "src/lib/cloister/post-merge*.ts"
      ],
      "source": "ai-inferred"
    },
    {
      "id": "project-home",
      "title": "Project home, workspaces and project views",
      "paths": [
        "src/dashboard/frontend/src/components/Stage/ProjectHome.tsx",
        "src/dashboard/frontend/src/components/home/**",
        "src/dashboard/frontend/src/components/project/**"
      ],
      "source": "ai-inferred"
    },
    {
      "id": "project-refresh",
      "title": "Project refresh schedule",
      "paths": [
        "src/dashboard/server/services/project-resource-refresh-queue.ts",
        "src/dashboard/server/services/github-issue-schedule.ts"
      ],
      "source": "ai-inferred"
    },
    {
      "id": "release-tooling",
      "title": "Release command and release checks",
      "paths": [
        "src/cli/commands/release.ts",
        "src/lib/release/**",
        "docs/RELEASING.md"
      ],
      "source": "ai-inferred"
    },
    {
      "id": "reload-deploy",
      "title": "pan reload, restart and build generations",
      "paths": [
        "src/lib/deploy/**",
        "src/lib/graceful-restart.ts",
        "src/lib/restart-*.ts"
      ],
      "source": "ai-inferred"
    },
    {
      "id": "remote-fly",
      "title": "Remote Fly machines and Sprites",
      "paths": [
        "src/lib/remote/**",
        "src/lib/remote-workspace.ts"
      ],
      "source": "ai-inferred"
    },
    {
      "id": "resources-page",
      "title": "Resources page",
      "paths": [
        "src/dashboard/frontend/src/components/resources/**",
        "src/dashboard/server/routes/resources*.ts"
      ],
      "source": "ai-inferred"
    },
    {
      "id": "review-pipeline",
      "title": "Review and test role pipeline",
      "paths": [
        "src/lib/cloister/review*.ts",
        "src/lib/review*.ts",
        "roles/review*.md"
      ],
      "source": "ai-inferred"
    },
    {
      "id": "session-vault",
      "title": "Session Vault",
      "paths": [
        "src/lib/vault/**"
      ],
      "source": "ai-inferred"
    },
    {
      "id": "setup-onboarding",
      "title": "Install, setup and first run",
      "paths": [
        "src/lib/installers/**",
        "src/lib/setup-installer.ts",
        "src/lib/prereqs/**",
        "src/lib/first-run-checks.ts"
      ],
      "source": "ai-inferred"
    },
    {
      "id": "skills",
      "title": "Skills, skill packs and overrides",
      "paths": [
        "src/lib/skill-overrides/**",
        "src/lib/skill-packs/**"
      ],
      "source": "ai-inferred"
    },
    {
      "id": "spanning-members",
      "title": "Polyrepo and spanning-issue members",
      "paths": [
        "src/lib/workspace-manager/issue-members.ts",
        "src/lib/workspace-manager/member-*.ts",
        "src/lib/project-repos.ts"
      ],
      "source": "ai-inferred"
    },
    {
      "id": "stage-dock",
      "title": "Stage panes and dock",
      "paths": [
        "src/dashboard/frontend/src/components/Stage/PaneLayoutView.tsx",
        "src/dashboard/frontend/src/components/Stage/renderPane.tsx",
        "src/dashboard/frontend/src/components/Stage/index.tsx",
        "src/dashboard/frontend/src/components/dock/**"
      ],
      "source": "ai-inferred"
    },
    {
      "id": "swarm-strike",
      "title": "Swarm slots, foreman and strike",
      "paths": [
        "src/lib/cloister/swarm*.ts",
        "src/lib/cloister/strike*.ts"
      ],
      "source": "ai-inferred"
    },
    {
      "id": "terminal-delivery",
      "title": "Terminal backends, PTY supervisor and message delivery",
      "paths": [
        "src/lib/terminal-backends/**",
        "src/lib/tmux*.ts",
        "src/dashboard/server/pty-hub*.ts",
        "src/supervisor/**"
      ],
      "source": "ai-inferred"
    },
    {
      "id": "ticket-workspace-page",
      "title": "Ticket workspace page and gather panel",
      "paths": [
        "src/dashboard/frontend/src/components/workspace/**"
      ],
      "source": "ai-inferred"
    },
    {
      "id": "top-bar",
      "title": "Top bar and connection banners",
      "paths": [
        "src/dashboard/frontend/src/App/topbar/**",
        "src/dashboard/frontend/src/components/DegradedModeBanner.tsx"
      ],
      "source": "ai-inferred"
    },
    {
      "id": "tts-voice",
      "title": "TTS, voice and speech",
      "paths": [
        "src/lib/tts*.ts",
        "src/voice/**"
      ],
      "source": "ai-inferred"
    },
    {
      "id": "verification-gates",
      "title": "Verification gate and quality-gate admission",
      "paths": [
        "src/lib/cloister/verification*.ts",
        "scripts/gate-admitted.mjs",
        "scripts/tsc-admitted.mjs"
      ],
      "source": "ai-inferred"
    },
    {
      "id": "workspace-docker",
      "title": "Workspace containers, Traefik and UAT stacks",
      "paths": [
        "src/lib/workspace/**",
        "src/lib/traefik.ts",
        "src/lib/docker-bridge-pool.ts"
      ],
      "source": "ai-inferred"
    },
    {
      "id": "xbrief-planning",
      "title": "xBRIEF plans, planning and task checklist",
      "paths": [
        "src/lib/xbrief/**",
        "src/lib/planning/**"
      ],
      "source": "ai-inferred"
    },
    {
      "id": "xbrief-viewer",
      "title": "xBRIEF viewer and Plan tab",
      "paths": [
        "src/dashboard/frontend/src/components/xbrief/**"
      ],
      "source": "ai-inferred"
    }
  ],
  "nodes": [
    {
      "issue": "PAN-7941",
      "rank": 1,
      "size": "XL",
      "importance": "medium",
      "score": 56,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "Epic: redesign the phone app and close the gaps to T3 Code, in 20 children. Planning only until the design review.",
      "rationale": "New epic, pinned behind the issues already pinned because its planning runs. Its value is that of its children: a phone app that is useful for a whole work session, with a dependable connection first.",
      "gate": "auto",
      "planning": "auto",
      "isEpic": true
    },
    {
      "issue": "PAN-8111",
      "rank": 2,
      "size": "M",
      "importance": "high",
      "score": 76,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "terminal-delivery",
          "source": "ai-inferred",
          "confidence": 0.9
        }
      ],
      "why": "A keyed tmux retry can press Enter on text the operator typed; two callers race over a temporary marker.",
      "rationale": "New issue, pinned with the other pipeline work. It is a reproduced fault in message delivery that submits unrelated operator text, though how often it happens live is unknown.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8203",
      "rank": 3,
      "size": "XL",
      "importance": "high",
      "score": 66,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "Epic: agent fleets. One coordinator sends work to specialist agents of others, without pairing machines.",
      "rationale": "New epic, pinned because it is in the pipeline. Ten children; PAN-8204 goes first, then the A2A client and the capability tags. It reuses the identity and approval rules of PAN-8185.",
      "gate": "auto",
      "planning": "auto",
      "isEpic": true
    },
    {
      "issue": "PAN-8572",
      "rank": 4,
      "size": "M",
      "importance": "high",
      "score": 70,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "release-tooling",
          "source": "ai-inferred",
          "confidence": 0.3
        }
      ],
      "why": "Release 0.105.0: a privacy evidence row for about 50 merges, a list of words to approve, and one release order.",
      "rationale": "New issue, pinned because it is in the pipeline. The next release waits for it: about 50 merges have no evidence row, and one statement on sent messages is no longer true. New words need the yes of the operator.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8565",
      "rank": 5,
      "size": "M",
      "importance": "high",
      "score": 66,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "acp-harness",
          "source": "ai-inferred",
          "confidence": 0.6
        },
        {
          "zone": "costs",
          "source": "ai-inferred",
          "confidence": 0.4
        },
        {
          "zone": "model-catalog",
          "source": "ai-inferred",
          "confidence": 0.9
        }
      ],
      "why": "Offer Grok 5 (beta) for the xAI key and in Grok Build, work with its CLI 2.x, and say plainly who has access.",
      "rationale": "New issue, pinned because it is in the pipeline. The operator asked for it as soon as possible. It is in review; PAN-8566 and PAN-8570 continue from it.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8573",
      "rank": 6,
      "size": "M",
      "importance": "medium",
      "score": 58,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "backlog-sequencer",
          "source": "ai-inferred",
          "confidence": 0.8
        },
        {
          "zone": "project-home",
          "source": "ai-inferred",
          "confidence": 0.4
        }
      ],
      "why": "Backlog rows are empty for seconds after opening the page; its data can take 2 to 14 s. Draw the known ID and title at once.",
      "rationale": "New issue, pinned because it is in the pipeline. It is reproduced and the cause is named. The slow answer of the sequence route also affects every other reader of it.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8567",
      "rank": 7,
      "size": "M",
      "importance": "medium",
      "score": 56,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "composer-chat",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "mobile-app",
          "source": "ai-inferred",
          "confidence": 0.8
        }
      ],
      "why": "Phone app: show the model of a conversation, and continue it with another model through a hand-off.",
      "rationale": "New issue, pinned because it is in the pipeline. The operator reported it. The phone hides both the model and the hand-off, although its access seems to allow the change.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8568",
      "rank": 8,
      "size": "S",
      "importance": "medium",
      "score": 54,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "mobile-app",
          "source": "ai-inferred",
          "confidence": 0.7
        }
      ],
      "why": "Phone app: a tap into a field with small text zooms the page for good. Use 16 px text on every phone screen.",
      "rationale": "New issue, pinned because it is in the pipeline. PAN-8340 repaired the conversation page; pairing, browser and time-lapse fields still trap the reader in a zoomed page.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8555",
      "rank": 9,
      "size": "S",
      "importance": "medium",
      "score": 46,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "accessibility",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Dark mode: board cards have an almost white outline, because a color class makes no CSS. Merged; being verified.",
      "rationale": "New issue, pinned because it is in the pipeline. It is merged and waits for its check on main. The fault touched 75 lines in every theme.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8557",
      "rank": 10,
      "size": "XS",
      "importance": "medium",
      "score": 46,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "e2e-specs",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "The browser test of the full top bar failed by chance: the page wrote its own count over the test's. Merged; being verified.",
      "rationale": "New issue, pinned because it is in the pipeline. It is merged and waits for its check on main. The failure turned an unrelated branch red.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8574",
      "rank": 11,
      "size": "XL",
      "importance": "medium",
      "score": 46,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "library",
          "source": "ai-inferred",
          "confidence": 0.9
        }
      ],
      "why": "Library 1/5: a shared catalog of books and standards, and a bookshelf with rules for each project. The other four build on it.",
      "rationale": "New issue, pinned because it is in the pipeline. A large new feature with a full written plan. It comes first in its series, because all other parts use its storage and permissions.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8575",
      "rank": 12,
      "size": "L",
      "importance": "medium",
      "score": 44,
      "condition": "ok",
      "dependsOn": [
        "PAN-8574"
      ],
      "zones": [
        {
          "zone": "library",
          "source": "ai-inferred",
          "confidence": 0.6
        },
        {
          "zone": "memory",
          "source": "ai-inferred",
          "confidence": 0.4
        }
      ],
      "why": "Library 2/5: give agents the passages that fit, and check every citation. Needs the catalog of PAN-8574.",
      "rationale": "New issue, pinned because it is in the pipeline. It gives the Library its use for agents. It reads the catalog and the permissions of PAN-8574, so it cannot be built before it.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8196",
      "rank": 13,
      "size": "L",
      "importance": "low",
      "score": 42,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "bots",
          "source": "ai-inferred",
          "confidence": 0.6
        },
        {
          "zone": "connect-integrations",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Managed bots: Feishu, Lark and macOS Messages on the machine of the bot. After PAN-8194.",
      "rationale": "New issue, pinned because it is in the pipeline. The plan is ready and implementation is scheduled through the order book. It runs only on the assigned machine and has limits per platform.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8577",
      "rank": 14,
      "size": "M",
      "importance": "low",
      "score": 36,
      "condition": "ok",
      "dependsOn": [
        "PAN-8574"
      ],
      "zones": [
        {
          "zone": "library",
          "source": "ai-inferred",
          "confidence": 0.6
        }
      ],
      "why": "Library 4/5: share a reading list with notes, without the books. Needs the bookshelves of PAN-8574; can run beside PAN-8575.",
      "rationale": "New issue, pinned because it is in the pipeline. It needs the shelves of PAN-8574 only. The body says that it can go on beside PAN-8575, so the shared zone is only a suggestion for these two.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8576",
      "rank": 15,
      "size": "L",
      "importance": "medium",
      "score": 40,
      "condition": "ok",
      "dependsOn": [
        "PAN-8574",
        "PAN-8575"
      ],
      "zones": [
        {
          "zone": "library",
          "source": "ai-inferred",
          "confidence": 0.7
        },
        {
          "zone": "memory",
          "source": "ai-inferred",
          "confidence": 0.8
        }
      ],
      "why": "Library 3/5: memory facts cite a passage and record adopt, adapt or reject. Needs the references of PAN-8574 and PAN-8575.",
      "rationale": "New issue, pinned because it is in the pipeline. It stores the reference format that PAN-8575 defines, and it changes the format and the checks of memory facts.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8578",
      "rank": 16,
      "size": "L",
      "importance": "low",
      "score": 34,
      "condition": "ok",
      "dependsOn": [
        "PAN-8574",
        "PAN-8575",
        "PAN-8576",
        "PAN-8577"
      ],
      "zones": [
        {
          "zone": "library",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Library 5/5: handbook, tutorials and reference. Needs PAN-8574 to PAN-8577 for its last check; drafts can start earlier.",
      "rationale": "New issue, pinned because it is in the pipeline. Documentation only. Every step must be checked against the four finished parts, so it cannot land before them.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-7156",
      "rank": 17,
      "size": "L",
      "importance": "critical",
      "score": 82,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "agent-liveness",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "host-memory",
          "source": "ai-inferred",
          "confidence": 0.8
        },
        {
          "zone": "verification-gates",
          "source": "ai-inferred",
          "confidence": 0.7
        }
      ],
      "why": "The operator had to reboot: agent work has no CPU, disk or memory limits. Add a low-priority slice, PSI holds and a pause-all action.",
      "rationale": "New substrate-improvement issue, placed with the critical blockers: on 2026-12-23 background agent work made the operator's workstation unusable and forced a reboot, which stops every agent as well as the operator. The memory governor never held anything back because about 17 GB was still available, and CPU pressure only warns. It overlaps PAN-3314 (one cgroup holds every agent), so plan the systemd slice layout for both together. It also changes when gates may start, so it shares the verification-gates zone with the other gate-queue issues; PAN-7146 has now landed. PAN-7155 was one cause of the load but does not have to land first. The issue asks for a supervised handoff because this is governor code.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-7436",
      "rank": 18,
      "size": "XL",
      "importance": "high",
      "score": 76,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "Epic: at most 20 automatic GitHub looks in the first 5 minutes, few connections. No open part is left: verify, then close.",
      "rationale": "Rank held. Its last three parts, PAN-7614, PAN-7623 and PAN-7640, are now closed. Quiet starts make 11 to 14 looks, below the limit of 20.",
      "gate": "auto",
      "planning": "auto",
      "isEpic": true
    },
    {
      "issue": "PAN-5527",
      "rank": 19,
      "size": "M",
      "importance": "high",
      "score": 70,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [
        {
          "zone": "conversation-runtime",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "xbrief-planning",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Overlaps merged PAN-5526 (consent field, unread marker); unique part is resuming a promotion interrupted by a dashboard death.",
      "rationale": "Rank unchanged; PAN-5526 merged, so that dependency is removed and the remaining scope (resuming an interrupted promotion) can now be refined.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6008",
      "rank": 20,
      "size": "S",
      "importance": "high",
      "score": 72,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "terminal-delivery",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Refused pan tell (open dialog) is never redelivered and its backup is named .delivered; handoff reports to the Flywheel were lost.",
      "rationale": "New substrate-improvement bug with a concrete incident: two handoff reports never reached the Flywheel because delivery was refused during a permission dialog and never retried. Lost agent-to-agent messages stall the pipeline silently, so it ranks with the other high delivery-reliability fixes; the fix sites are named and the acceptance tests are clear.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6012",
      "rank": 21,
      "size": "M",
      "importance": "high",
      "score": 72,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "agent-liveness",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "remote-fly",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "terminal-delivery",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Remote Fly kickoff pasted but never submitted after echo-confirm 502; machine billed idle 16h. Confirm turn start, read remote liveness.",
      "rationale": "New bug found by the PAN-5960 smoke test: a failed kickoff counts as delivered and remote liveness reads the local backend, so a paid Fly machine idled 16 hours unnoticed. It wastes money silently and blocks remote work, so it ranks with the other start/hand-off strand bugs; it shares the echo-confirm 502 root with PAN-3560.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6077",
      "rank": 22,
      "size": "S",
      "importance": "high",
      "score": 72,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "agent-isolation",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Security follow-up to PAN-5986: agent tokens can list every pending request; conversation delivery dir not bound to its id.",
      "rationale": "Dependency PAN-5986 merged (#6074), so this security follow-up is now unblocked; rank kept at 16. Any agent token can read every pending request, and a tampered conversation row could redirect a delivered file.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6099",
      "rank": 23,
      "size": "S",
      "importance": "high",
      "score": 72,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "terminal-delivery",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Peer dashboard with own OVERDECK_HOME reuses shared 'overdeck' tmux socket and rewrites its global HOME; agents could get wrong home",
      "rationale": "New substrate safety bug seen in the PAN-5754 isolation test: a non-/tmp test OVERDECK_HOME without a socket override pinned HOME on the shared tmux server, the PAN-3673 class the earlier guard missed. Small, well-specified fix with a stated test, so it joins the high tier beside other substrate follow-ups.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-7907",
      "rank": 24,
      "size": "S",
      "importance": "high",
      "score": 68,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "agent-hooks",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "xbrief-planning",
          "source": "ai-inferred",
          "confidence": 0.6
        }
      ],
      "why": "A second dashboard writes its planning launcher and context files into ~/.overdeck of the main home. Same class as PAN-6099.",
      "rationale": "New issue, placed beside PAN-6099 because it is the same leak between two homes: with a shared issue prefix, two dashboards overwrite each other's planning launcher. PAN-4453 is the Codex case of it.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6123",
      "rank": 25,
      "size": "XS",
      "importance": "high",
      "score": 72,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "agent-isolation",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Isolation read-deny names old browser-profiles path; real profiles dir (cookies) is readable by isolated agents. One-line fix + test.",
      "rationale": "New issue: the isolation policy denies a path the browser host no longer uses, so isolated agents can read the real profile directory, which holds session cookies; the fix is a one-constant change with a test, so it ranks with the other small high-value substrate fixes.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6125",
      "rank": 26,
      "size": "M",
      "importance": "high",
      "score": 70,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "agent-hooks",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "agent-isolation",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Follow-ups to closed PAN-6110: hook install follows symlinks, transient git-dir names leave placeholders (MERGE_HEAD). Overlaps PAN-6002.",
      "rationale": "New issue from the PAN-6110 hotfix review: a symlink-following hook install and leftover transient git-dir placeholders can break host git, and item 2 is the open design question of PAN-6002, so this ranks just above it in the substrate band.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6335",
      "rank": 27,
      "size": "S",
      "importance": "high",
      "score": 70,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "anywhere-account",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Prod sign-in confirm page hands off to the native app by meta-refresh; Android Custom Tabs may block it. Verify on a device now.",
      "rationale": "New follow-up from #6314: the confirmation step is already live, and if Android blocks the gestureless external-scheme hand-off then native app sign-in is broken today, so it ranks with the top security follow-ups despite being a one-off verification.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6543",
      "rank": 28,
      "size": "M",
      "importance": "high",
      "score": 70,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "15 unsettled CodeRabbit findings on merged PAN-630 ACLs, several Major (stale member streams, unchecked stop result).",
      "rationale": "New follow-up on the just-merged multi-tenant ACL work; several Major findings touch access enforcement (member streams that outlive membership, connections left open when token persistence fails), so it ranks beside other merged-PR CodeRabbit follow-ups in the high tier. Each finding is either fixed or closed with a reason.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5833",
      "rank": 29,
      "size": "M",
      "importance": "high",
      "score": 68,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "reload-deploy",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "18 unsettled CodeRabbit findings (6 major) on the merged boot resume dialog: stop-during-startup block, incident overwrite.",
      "rationale": "New follow-up to PAN-5803, which merged before its CodeRabbit review was settled. Six findings are major correctness bugs in substrate recovery code (a stop during startup can block later Resume all runs, boot recovery can replace a newer Herdr incident, a vanishing pause-state file aborts the boot scan), so it ranks directly after its parent.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5381",
      "rank": 30,
      "size": "S",
      "importance": "high",
      "score": 76,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [],
      "why": "Project roots are cached (PAN-5812), the pull request sync is repaired (PAN-7548). Check loadIssueStatesForProject, then close.",
      "rationale": "Rank held; PAN-7548 closed, so the pull request sync is done and main caches each project root for 30 s (PAN-5812). What remains is to check loadIssueStatesForProject for repeated work and to take a fresh profile against the 2 percent target.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-7857",
      "rank": 31,
      "size": "XS",
      "importance": "high",
      "score": 72,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "dependency-updates",
          "source": "ai-inferred",
          "confidence": 0.9
        },
        {
          "zone": "release-tooling",
          "source": "ai-inferred",
          "confidence": 0.4
        }
      ],
      "why": "node-forge 1.5.0 ends six accepted high advisories. Do it on 2027-01-03: from 01-04 CI and the release check refuse them.",
      "rationale": "Rank held, score a little higher: four more advisories came with PAN-8067, so six exceptions now end on the same day. 1.5.0 is too young before 2027-01-03 18:29 UTC.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5913",
      "rank": 32,
      "size": "S",
      "importance": "high",
      "score": 66,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [
        {
          "zone": "merge-door",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "pipeline-state",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "spanning-members",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Polyrepo merge run that finds no changed repos ends with no merge.completed or merge.failed; journal outcome undecided.",
      "rationale": "New. MIN-1201 left an open merge attempt in its journal because the no-changes-only exit is refused by the lifecycle's merged-evidence check. The body leaves open what that exit should journal, so it needs that decision before work starts.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8041",
      "rank": 33,
      "size": "S",
      "importance": "high",
      "score": 66,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "xbrief-planning",
          "source": "ai-inferred",
          "confidence": 0.7
        }
      ],
      "why": "pan task done does not find the plan in a handoff worktree, so supervised work cannot close its items by the command.",
      "rationale": "New substrate issue, placed beside the other pan task done fault PAN-6423. Every issue needs a plan with closed items, so each supervised conversation outside the workspace meets it; the way around is to call an internal function.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6009",
      "rank": 34,
      "size": "S",
      "importance": "high",
      "score": 64,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "merge-door",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "UAT promote follow-ups from the #6003 review: abandon/resume race (re-check then 409), two untested guards, no-head batches.",
      "rationale": "New substrate follow-up to the just-merged PAN-5995; ranked high by the substrate label floor but below PAN-5995's old slot at 16 because the review states none of the three items blocks and git and the database stay consistent in every case. It sits beside PAN-6000, which touches the same UAT promote and reconciler code.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5899",
      "rank": 35,
      "size": "S",
      "importance": "high",
      "score": 62,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "connect-integrations",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "pipeline-state",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "review-pipeline",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Merged-PR guard gaps after #5861: /trigger route still refuses follow-ups, ancestor heads count as follow-ups, journal prefix.",
      "rationale": "New substrate-improvement follow-up from the review of PR #5861. Gap 1 means the /trigger route still refuses a follow-up PR that the request route accepts, so it ranks just behind PAN-5868 in the high tier despite its stated Low priority; each fix is small with named tests.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6094",
      "rank": 36,
      "size": "M",
      "importance": "high",
      "score": 74,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "costs",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Unpriced models record no cost event at all (~524k requests lost); record tokens with cost null + priced:false and re-price later",
      "rationale": "New substrate bug from the PAN-6086 transcript scan: a missing price silently drops the whole usage row from events.jsonl and cost_events, so usage is lost, not just unpriced. Recording a null-cost row and re-pricing in pan cost backfill closes the data-loss path; it ranks with the other cost-path fixes (PAN-4544) behind the in-pipeline PAN-6090 archive loader.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5969",
      "rank": 37,
      "size": "S",
      "importance": "high",
      "score": 72,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "agent-hooks",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "costs",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Hook heartbeats that time out stay buffered until the agent next fires a hook, so runtime state goes stale on a busy dashboard.",
      "rationale": "New substrate issue split out of PAN-5812: thousands of buffered heartbeats mean activity, waiting and model state are wrong exactly when the dashboard is loaded. Small, well-scoped fix with a measurable acceptance.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5971",
      "rank": 38,
      "size": "S",
      "importance": "high",
      "score": 70,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [
        {
          "zone": "agent-hooks",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Mostly done by PAN-7178 (#7196): an index line is added on a session change or once a minute, not per call. Verify and close.",
      "rationale": "Rank held, but little is left to build. The heartbeat hook on main skips the line when the session, model and path are unchanged and the last line is under 60 seconds old, which also keeps the activity signal for restart recovery. A long session still gains up to one line a minute, so decide whether that meets the acceptance text.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6084",
      "rank": 39,
      "size": "S",
      "importance": "high",
      "score": 70,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "agent-isolation",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "setup-onboarding",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "GET /api/prerequisites probes bwrap/socat (sha256, up to 5x10s pkg-manager probes) per request even when isolation is unused.",
      "rationale": "Rank kept; its dependency PAN-6073 merged in PR #6081, so the prerequisites probe it optimizes now exists on main and the issue is unblocked.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-7169",
      "rank": 40,
      "size": "L",
      "importance": "high",
      "score": 72,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "cliproxy",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "local-models",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "plan-usage",
          "source": "ai-inferred",
          "confidence": 0.6
        }
      ],
      "why": "82 fetches in 67 files can still hang forever on a body read; move them to withRequestLimit. PAN-7164's helper is on main: unblocked.",
      "rationale": "Rank held. PAN-7164 has merged, so the withRequestLimit helper, the lint and the baseline file this issue empties are on main and nothing holds it back. It removes the remaining places where the same hang can happen again. The change is mechanical and can be split, starting with the code the server runs in the background.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-7372",
      "rank": 41,
      "size": "M",
      "importance": "high",
      "score": 69,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "Each start looks up session ids of 4,279 stopped agents before the server listens: 1.7 s or more; target 200 ms.",
      "rationale": "Rank held among the follow-ups of PAN-7176. It is the largest known job before the first answer and grows with every agent ever started. PAN-7379 merged as #7400 and its plan (D6) leaves the session ids to this issue, because they come from other files and must be kept over a restart, so it can be planned now. Measure the lookup again on that build first.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-7102",
      "rank": 42,
      "size": "M",
      "importance": "high",
      "score": 74,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [
        {
          "zone": "agent-liveness",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "flywheel",
          "source": "ai-inferred",
          "confidence": 0.6
        }
      ],
      "why": "Deacon can't read tracker labels, so every autonomous start is refused; decide: feed it labels or delete the path.",
      "rationale": "Rank kept now that PAN-6965 has merged: its order-book release fix and gate checks are on main, but they have no effect through this path, because the gates run only in the Deacon process, where the shared issue service never starts, so every release source is refused with labels-unavailable. It still needs a decision between supplying labels (with five safety gaps to settle) and deleting the path.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6556",
      "rank": 43,
      "size": "M",
      "importance": "high",
      "score": 72,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "codex-runtime",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "lanes",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Closed gauntlet runs leave ~100 Codex app-servers alive (~11 GiB RAM), starving other projects' test gates. Needs safe close-and-release.",
      "rationale": "New issue ranked with the other lane-lifecycle fixes (PAN-6258, PAN-6016) because leaked app-servers held about 11 GiB of RAM and squeezed quality-gate admission for every project; the body has clear acceptance checks and asks for supervised review.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5970",
      "rank": 44,
      "size": "M",
      "importance": "high",
      "score": 68,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "conversation-list",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Conversation list builds re-read ~200 non-live rows each time; cache per-row reads so the first list after a reload is under 3 s.",
      "rationale": "New substrate issue split out of PAN-5812: the first conversation-list request after a reload waits 3-29 s on a busy host. Well-scoped caching with call-count tests.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6088",
      "rank": 45,
      "size": "M",
      "importance": "high",
      "score": 68,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "post-merge-closeout",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "reload-deploy",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "review-pipeline",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Reaper follow-ups from #6085: overlapping passes after Cloister restart, reviewer dispatch on closed issue, error surfacing",
      "rationale": "New substrate-improvement follow-up to merged PAN-6066: a stop/start can run two reaper passes at once, and stalled-review recovery can dispatch reviewers on an issue being reaped. Six concrete items with file pointers; ranked with the other post-merge follow-ups.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6210",
      "rank": 46,
      "size": "S",
      "importance": "high",
      "score": 68,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "agent-isolation",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "8 CodeRabbit findings on merged PAN-6196: isolation Settings save can drop sibling agents values and shows values the launcher ignores.",
      "rationale": "New follow-up to the just-merged PAN-6196 isolation docs and Settings section. Three Major findings are real defects (a settings save that can drop sibling config values, a UI that reports merged values the launcher does not use, and a docs claim that does not hold for Codex), so it ranks with the other isolation hardening items rather than with routine CodeRabbit tails.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6504",
      "rank": 47,
      "size": "XS",
      "importance": "high",
      "score": 68,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "reload-deploy",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Negative 'harness not installed' result is cached for the process life; spawns fail after install until dashboard restart.",
      "rationale": "New issue: a verified one-function fix in src/lib/harness-resolve.ts (cache only positive results) that unblocks non-Claude harness spawns after install without a restart; ranked with other small high-value spawn and substrate fixes.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8469",
      "rank": 48,
      "size": "S",
      "importance": "high",
      "score": 66,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [
        {
          "zone": "github-api",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "With only gh auth login, no single GitHub issue text can be read, so bots cannot start work. Decide whose account comments.",
      "rationale": "New issue, placed beside the other setup faults. The recommended GitHub sign-in is not enough: one issue answers 503, and a bot's request to start work is refused. The body leaves open how the token is read and whose account writes comments.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6016",
      "rank": 49,
      "size": "S",
      "importance": "high",
      "score": 66,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "conversation-runtime",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "lanes",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Archive remote-lane stand-ins locally when the owner archives them, so the 2 s list refresh stops reading 23 hidden rows.",
      "rationale": "New substrate-improvement follow-up to merged PAN-5805; it is a self-contained list-refresh cost fix with clear tests, so it sits beside the related PAN-5970 list-rebuild cache work at the high tier.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6332",
      "rank": 50,
      "size": "S",
      "importance": "high",
      "score": 64,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "anywhere-account",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Agent-driven browser tabs can open account.overdeck.ai and GitHub OAuth authorize pages; add navigation-policy deny rules.",
      "rationale": "New defence-in-depth follow-up from #6314: an agent-controlled tab acting in the sign-in or OAuth flow could act for the operator, so it ranks beside the other isolation fence fixes from PAN-6231.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6334",
      "rank": 51,
      "size": "S",
      "importance": "high",
      "score": 64,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "anywhere-account",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "resolveSignIn runs before the #6314 confirm step, so an abandoned sign-in still creates users rows; resolve only after confirm.",
      "rationale": "New follow-up from #6314: unconfirmed sign-ins leave lasting account state (and open-signup admission), a correctness and abuse gap that sits with the other PAN-6231 audit fixes at rank 20.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8109",
      "rank": 52,
      "size": "S",
      "importance": "high",
      "score": 70,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "conversation-runtime",
          "source": "ai-inferred",
          "confidence": 0.3
        },
        {
          "zone": "flywheel",
          "source": "ai-inferred",
          "confidence": 0.4
        }
      ],
      "why": "The Flywheel still compacts at 1 M tokens from an old launch value; about 30 to 50 dollars a day. Doctor should name such sessions.",
      "rationale": "New issue, placed high because the saving is large for a small change. The relaunch of the Flywheel is a manual step at a quiet moment, right after a compaction.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8108",
      "rank": 53,
      "size": "M",
      "importance": "high",
      "score": 70,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "terminal-delivery",
          "source": "ai-inferred",
          "confidence": 0.3
        }
      ],
      "why": "Agents print whole files: output above 8,000 characters costs about 207 dollars a day. Measure first, then limit by role.",
      "rationale": "New issue, the largest avoidable cost that the token audit still finds. The size of the real saving is open: if half of the cut results need a second command, nothing is saved.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6494",
      "rank": 54,
      "size": "S",
      "importance": "high",
      "score": 64,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "lanes",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "8 CodeRabbit findings (2 Major) on merged PAN-6481 lanes memo fix: read failures cached as valid, stale builds eat the next deadline.",
      "rationale": "New follow-up on a critical substrate performance fix. Two Major findings could bring back stale or failed lanes reads, so it ranks with the other high CodeRabbit follow-ups on merged substrate work.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6539",
      "rank": 55,
      "size": "S",
      "importance": "high",
      "score": 62,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "8 CodeRabbit findings (5 Major) on merged PAN-6514 merge gate: check not bound to merging artifact, bad values disable enforcement.",
      "rationale": "New follow-up to PAN-6514, whose PR #6537 merged with eight unsettled CodeRabbit findings; five are Major correctness gaps in the opt-in acceptance-evidence merge gate (the check is not bound to the artifact that merges, an unreadable newer receipt can restore an older pass, invalid-value formatting can disable enforcement, the policy is not resolved at the reviewed commit). The gate is opt-in so blast radius is limited, but a merge gate that can be silently bypassed undermines the verified-delivery campaign, so it ranks with other Major merge-path follow-ups such as PAN-6494.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6499",
      "rank": 56,
      "size": "S",
      "importance": "high",
      "score": 60,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "agent-hooks",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "conversation-runtime",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "costs",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "5 CodeRabbit findings on merged PAN-6461 PR #6498: hook records first-write cost keys against an unverified archive replacement.",
      "rationale": "New auto-filed follow-up to the PAN-6461 cost-archive fix, which merged before its CodeRabbit review settled. One Major finding (first-write keys recorded against an unverified replacement) can still drop or double-count cost events, so it sits beside its parent; the four Minor findings keep it small.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8305",
      "rank": 57,
      "size": "XS",
      "importance": "high",
      "score": 60,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "bots",
          "source": "ai-inferred",
          "confidence": 0.4
        },
        {
          "zone": "conversation-runtime",
          "source": "ai-inferred",
          "confidence": 0.4
        }
      ],
      "why": "1 Major CodeRabbit finding on merged PAN-8188 PR #8296: the conversation list may disclose information. Check it first.",
      "rationale": "New issue, placed with the follow-ups that hold Major findings. PAN-8188 promises each person a private Home, so a possible disclosure in the conversation list should be checked before more bot work builds on it.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8527",
      "rank": 58,
      "size": "S",
      "importance": "high",
      "score": 60,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "approval-gate",
          "source": "ai-inferred",
          "confidence": 0.4
        },
        {
          "zone": "connect-integrations",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "2 CodeRabbit findings on merged PAN-8477 PR #8522: a Major and a Minor claim of an authorization bypass. Check the Major first.",
      "rationale": "New issue, placed with the follow-ups that hold Major findings. PAN-8477 lets a person in a chat ask for work, so a possible bypass of that permission must be confirmed or closed with a reason.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8396",
      "rank": 59,
      "size": "M",
      "importance": "high",
      "score": 60,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "bots",
          "source": "ai-inferred",
          "confidence": 0.8
        },
        {
          "zone": "costs",
          "source": "ai-inferred",
          "confidence": 0.4
        },
        {
          "zone": "memory",
          "source": "ai-inferred",
          "confidence": 0.3
        }
      ],
      "why": "22 CodeRabbit findings on merged PAN-8193 PR #8395; 6 Major: possible open access to bot costs, and gaps in the spending limits.",
      "rationale": "New issue, placed after PAN-8305, which also reports a possible access fault in the managed bots. Check the authorization finding on the cost route first, then the findings that let a bot spend past its budget.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8513",
      "rank": 60,
      "size": "S",
      "importance": "medium",
      "score": 60,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "e2e-specs",
          "source": "ai-inferred",
          "confidence": 0.9
        }
      ],
      "why": "Ask a fresh test dashboard for its first data once: the first page then needs 1.4 s, not 5.6 s. Follow-up of merged PAN-8511.",
      "rationale": "New issue, placed beside PAN-7395. PAN-8511 only raised the limit, so real failures are slower to report and each spec still waits for a slow first page. The body has measurements and names the routes.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8403",
      "rank": 61,
      "size": "M",
      "importance": "high",
      "score": 57,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "delegation",
          "source": "ai-inferred",
          "confidence": 0.8
        },
        {
          "zone": "skills",
          "source": "ai-inferred",
          "confidence": 0.4
        }
      ],
      "why": "17 CodeRabbit findings on merged PAN-8214 PR #8400; 4 Major: a retry can start a second worker, a failed cancel cannot be repeated.",
      "rationale": "New issue, placed with the follow-ups that hold Major findings. The start and cancel faults can leave workers running without control. Two Minor findings report possible disclosure of data in the playbook route and parser.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6502",
      "rank": 62,
      "size": "S",
      "importance": "high",
      "score": 60,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "7 Minor CodeRabbit findings on merged PAN-6483 PR #6501: git-dir-fs fast-path fingerprint misses upstream/remote refs and inherited config.",
      "rationale": "New CodeRabbit follow-up on the merged PAN-6483 git-storm fix. Most findings concern the new git-dir-fs fast path, where a fingerprint that misses upstream or remote refs can serve stale branch data, so it sits with the other substrate follow-ups such as PAN-6494.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4675",
      "rank": 63,
      "size": "S",
      "importance": "critical",
      "score": 84,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "github-api",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "merge-door",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "post-merge-closeout",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "One transient gh label timeout aborts post-merge lifecycle; merge door replies Already merged, so the issue can never close.",
      "rationale": "New this pass. addLabel in merge-agent.ts uses Effect.promise, so one gh network timeout becomes a defect that skips pausing agents and stopping the stack, and the merge door then refuses re-runs with Already merged. PAN-4299 is stuck half-closed right now, and pan close refuses on DoD row 5. Substrate bug with clear AC, so it slots into the free rank 19 beside the other merge and close-out fixes; it overlaps PAN-3557 (label retry), and fixing either should consult the other.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4705",
      "rank": 64,
      "size": "S",
      "importance": "high",
      "score": 76,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "verification-gates",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "quality-gate-admission test leaks a poller past afterEach rmSync; unhandled ENOENT fails unrelated PR CI shards.",
      "rationale": "New since the prior pass. A latent race in the PAN-4546 admission test fails whole CI shards with an unhandled ENOENT on PRs that never touch it (seen on #4703), costing verification attempts pipeline-wide. It sits beside PAN-4680, the sibling flake fix, because both keep CI verification honest; the fix is small and scoped to one test file or publishExclusive.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8531",
      "rank": 65,
      "size": "S",
      "importance": "medium",
      "score": 50,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "e2e-specs",
          "source": "ai-inferred",
          "confidence": 0.8
        }
      ],
      "why": "Three browser specs outside CI fail on main; on a phone a toast also covers the buttons of an open dialog.",
      "rationale": "New issue, placed after the records of flaky tests. CI does not run these specs, so main stays green, but the toast over a dialog is a real fault for a person on a phone.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-7395",
      "rank": 66,
      "size": "M",
      "importance": "high",
      "score": 70,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "ci-workflows",
          "source": "ai-inferred",
          "confidence": 0.8
        }
      ],
      "why": "All 10 test shards and one lint job exceed the 480 s budget: root 648 to 869 s, e2e 820 to 972 s. Every PR waits for them.",
      "rationale": "Rank held. The slowest e2e shard went from 851 to 972 seconds, and the lint job for Effect is now over its budget too. PAN-8513 takes some seconds from each spec that starts a dashboard.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8544",
      "rank": 67,
      "size": "XS",
      "importance": "medium",
      "score": 46,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "e2e-specs",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "One flaky failure of the PAN-8316 spec on main. PAN-8540, which looked for the cause, is closed. Close it if it does not fail again.",
      "rationale": "Rank held. PAN-8540, which names the same run, is closed, so nothing holds this record back and there may be nothing left to build.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8266",
      "rank": 68,
      "size": "XS",
      "importance": "medium",
      "score": 48,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "ci-workflows",
          "source": "ai-inferred",
          "confidence": 0.4
        }
      ],
      "why": "bare-host-macos failed on main twice and passed on a rerun. PAN-8521, which repairs the cause, is closed; check if it returns.",
      "rationale": "Rank held. PAN-8521 explained run 53255188299 and is closed, so this record can close if the job does not fail again.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8561",
      "rank": 69,
      "size": "S",
      "importance": "medium",
      "score": 42,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "accessibility",
          "source": "ai-inferred",
          "confidence": 0.3
        },
        {
          "zone": "e2e-specs",
          "source": "ai-inferred",
          "confidence": 0.7
        }
      ],
      "why": "The contrast test of all pages takes up to 144 s in CI, over its own limit of 90 s. Measure where the time goes, then shorten it.",
      "rationale": "New issue, placed after the other browser test tickets. Nothing fails, but every pull request waits for this part, which PAN-7395 already names as over its budget.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6093",
      "rank": 70,
      "size": "S",
      "importance": "high",
      "score": 64,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [
        {
          "zone": "agent-isolation",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "costs",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Agent tokens lack read:costs yet get cost fields on /ws/rpc and SSE; policy (allow vs redact) is undecided in the issue",
      "rationale": "New substrate scope-leak issue: the read:costs restriction is bypassed by cost fields on the event stream, and PAN-832 (#6092) adds another. The fix is small once the policy is chosen, but the issue leaves allow-vs-redact open, so it stays needs-refinement and sits just below the PAN-6077 token-scope follow-up.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8119",
      "rank": 71,
      "size": "S",
      "importance": "high",
      "score": 72,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "memory",
          "source": "ai-inferred",
          "confidence": 0.8
        }
      ],
      "why": "Memory recovery sends transcript text to a provider although observations are switched off.",
      "rationale": "New issue. Found by the memory review PAN-8110. It ignores an opt-out for transcript data, so it goes beside the other data exposure repairs.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8116",
      "rank": 72,
      "size": "S",
      "importance": "high",
      "score": 70,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "memory",
          "source": "ai-inferred",
          "confidence": 0.6
        }
      ],
      "why": "Full prompts are stored in daily logs for ever, also when retrieval is off; 1.1 GB so far.",
      "rationale": "New issue. Found by the memory review PAN-8110. The logs keep private prompt text without a time limit, so it goes beside the other data exposure repairs.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8223",
      "rank": 73,
      "size": "M",
      "importance": "medium",
      "score": 62,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "anywhere-account",
          "source": "ai-inferred",
          "confidence": 0.7
        }
      ],
      "why": "Take the paid Anywhere plans live, step by step. PAN-8156 is merged. Most steps need the operator's own yes.",
      "rationale": "Rank held. PAN-8156 has merged, so nothing is left before it. The review at Creem, the live key and each deploy are the operator's, so an agent can only prepare most steps.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6117",
      "rank": 74,
      "size": "XS",
      "importance": "high",
      "score": 64,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "verification-gates",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Quality-gate log mixes admission wait with run time; record waitMs and runMs separately so queue tuning can be measured.",
      "rationale": "Rank held. PAN-7338 (#7350) now writes one line per gate with its wait and run time to a separate gate log, so queue tuning can already be measured. What is left is small: the same two numbers in the verification result, its artifact and the worker log.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6301",
      "rank": 75,
      "size": "S",
      "importance": "high",
      "score": 62,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "agent-isolation",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Invert the isolated-token /ws/rpc method restriction to default-deny, matching the HTTP fence, so new RPCs start closed.",
      "rationale": "New PAN-6231 follow-up with a substrate label, so the high floor applies. It is explicitly non-blocking and isolation is off by default, so it sits in the small-hardening band at 24 rather than beside the audit findings at 20.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6302",
      "rank": 76,
      "size": "XS",
      "importance": "high",
      "score": 60,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "agent-isolation",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "order-books",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Pin ORDER_GET_PATH in the isolated-agent fence to the exact order-book read routes so a new /api/orders/<word> GET is not opened.",
      "rationale": "New PAN-6231 follow-up with a substrate label; a one-pattern tightening that is non-blocking, so it joins the small-hardening band at 24.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-7539",
      "rank": 77,
      "size": "S",
      "importance": "medium",
      "score": 55,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "github-api",
          "source": "ai-inferred",
          "confidence": 0.3
        }
      ],
      "why": "3 CodeRabbit findings on merged PAN-7515 PR #7528; 1 Major: on a first visit the page's reads wait for a session mint without a limit.",
      "rationale": "New follow-up issue, placed above the other single-Major follow-ups because the finding is on the path of the first page. On main, a browser without a session holds both bundle reads until the mint settles, and that wait has no limit of its own. Check whether the mint request can hang, then bound it. The other two findings are Minor.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8375",
      "rank": 78,
      "size": "S",
      "importance": "medium",
      "score": 55,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "conversation-runtime",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "mobile-app",
          "source": "ai-inferred",
          "confidence": 0.3
        },
        {
          "zone": "needs-you",
          "source": "ai-inferred",
          "confidence": 0.9
        }
      ],
      "why": "4 CodeRabbit findings on merged PAN-8359 PR #8370; 1 Major: a resume counts as a success before its state is saved.",
      "rationale": "New issue, placed beside PAN-7539, which also has one Major finding. It concerns answers that start a stopped conversation. The finding about answers at the same time overlaps PAN-8376, which is merged, so check that one first.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6586",
      "rank": 79,
      "size": "M",
      "importance": "high",
      "score": 64,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "Convert 17 sleep-then-assert waits in 12 test files to eventually()/fake timers; each is a CI flake. Needs PAN-6580 helper.",
      "rationale": "Rank unchanged; its dependency PAN-6580 merged (PR #6590) on 2026-12-14, so the dependsOn link was removed. New follow-up of PAN-6580. Sleep-then-assert waits pass only when the sleep is long enough, so they are the direct cause of the CI flakes that redden unrelated PRs; ranked beside PAN-6561, the same flake class. Needs the eventually() helper and wall-clock ratchet PAN-6580 adds.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6561",
      "rank": 80,
      "size": "XS",
      "importance": "high",
      "score": 62,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "agent-liveness",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "verification-gates",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Flaky admission test misses its 4 s real-time drive budget under load; reddens unrelated PRs' CI shards. Small budget/fake-time fix.",
      "rationale": "New issue. A flaky CI test fails unrelated PRs (seen on #6555 shard 2/4), which stalls the merge pipeline, so it ranks with the other quality-gate-admission test hardening (PAN-4705) near the top; the fix is a small change to the drive budget or to fake-time-only admission in one test file.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6587",
      "rank": 81,
      "size": "M",
      "importance": "high",
      "score": 62,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "Move 13 elapsed-time assertions (11 files) out of the 5 s unit run or onto fake time; flake source. Needs PAN-6580 ratchet.",
      "rationale": "Rank unchanged; its dependency PAN-6580 merged (PR #6590) on 2026-12-14, so the dependsOn link was removed. New follow-up of PAN-6580. Assertions on real elapsed time fail under shard load, so they share the flake class of PAN-6561; ranked beside it. Needs the wall-clock lint baseline PAN-6580 adds.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4555",
      "rank": 82,
      "size": "XS",
      "importance": "medium",
      "score": 70,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "costs",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Date gate passed 2026-12-01: raise gemini-4-argon and gemini-4-carbon pricing rows to list rates; costs read at half today.",
      "rationale": "Promoted from the tail because its date gate (start on or after 2026-12-01) has now passed. Until the pricing rows change, cost tracking reports Gemini 4 Argon usage at half its real cost, and the body lists the exact rows and values, so this is an XS, ready change.",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-4572",
      "rank": 83,
      "size": "M",
      "importance": "medium",
      "score": 58,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "Residual re-render offenders PAN-4560 profiled but left: unmemoized deck rows, App 5 s poll, clock/selector identity bugs.",
      "rationale": "PAN-4560 merged (closed completed 2026-10-20), so this follow-up is now unblocked; rank held at 19 near the top tier because its offenders are already measured and file-referenced.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8107",
      "rank": 84,
      "size": "M",
      "importance": "medium",
      "score": 58,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "A time stamp at the end of the system prompt may make each agent start miss the cache; up to 30 dollars a day. Measure first.",
      "rationale": "New issue, placed below PAN-8108 because the saving is smaller and unproven. A two-session measurement decides whether anything is built.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5180",
      "rank": 85,
      "size": "M",
      "importance": "medium",
      "score": 52,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "Tab-open REST burst (~45 requests) delays every client 1.0-1.4 s; uncached prerequisite and status probes.",
      "rationale": "Moved up from 465: PAN-7177, the browser part of the performance sweep the operator asked for on 2026-12-23, names this issue as part of its area. It sits beside PAN-4572, the other known browser-side performance follow-up.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-7356",
      "rank": 86,
      "size": "M",
      "importance": "medium",
      "score": 54,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "conversation-runtime",
          "source": "ai-inferred",
          "confidence": 0.4
        }
      ],
      "why": "First switch to a conversation took over 300 ms in 2 of 13 tries (max 325). Record when the first frame arrives, then fix that part.",
      "rationale": "New follow-up of the closed PAN-7177, placed with the browser performance follow-ups. The median is 147 ms and the misses are at most 25 ms over the target, so users hardly notice it. The cause is not proven, and the first step is to measure the WebSocket frames.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-7187",
      "rank": 87,
      "size": "S",
      "importance": "medium",
      "score": 58,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "costs",
          "source": "ai-inferred",
          "confidence": 0.4
        }
      ],
      "why": "overdeck.db has no planner statistics, so SQLite read a 2.3M-row table for one query (up to 3.6 s); add a measured PRAGMA optimize.",
      "rationale": "New follow-up from PAN-7176. The one query known to be wrong is already fixed on main by #7184, so this guards against the next one; it leads the three small dashboard performance follow-ups because a bad plan can block the main thread for seconds.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6340",
      "rank": 88,
      "size": "S",
      "importance": "medium",
      "score": 58,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "review-pipeline",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Superseded review runs leave a review.md with a Verdict line the journal never recorded; mark superseded runs and stamp verdicts.",
      "rationale": "New: misleading review artifacts caused no bad merge, but readers and tools misread them as approvals; small, well-specified fix, so medium priority among pipeline hygiene items.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6623",
      "rank": 89,
      "size": "S",
      "importance": "medium",
      "score": 60,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "e2e-specs",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "left-column",
          "source": "ai-inferred",
          "confidence": 0.7
        }
      ],
      "why": "PAN-6621 excluded the left-column divider spec from CI; fix its geometry/pointer flakes over 40 runs and remove the exclusion marker.",
      "rationale": "PAN-6621 closed 2026-12-15, so the dependency is gone and the spec repair is unblocked; rank held with other CI-test repairs.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8367",
      "rank": 90,
      "size": "M",
      "importance": "medium",
      "score": 60,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "acp-harness",
          "source": "ai-inferred",
          "confidence": 0.9
        },
        {
          "zone": "needs-you",
          "source": "ai-inferred",
          "confidence": 0.4
        }
      ],
      "why": "OpenCode: its question tool always fails in Overdeck, so the operator never sees the question.",
      "rationale": "New issue from the harness check of PAN-8359, placed with the near conversation faults. The ACP host handles only permission requests, and the turn goes on without an answer.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8368",
      "rank": 91,
      "size": "M",
      "importance": "medium",
      "score": 56,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "acp-harness",
          "source": "ai-inferred",
          "confidence": 0.9
        },
        {
          "zone": "needs-you",
          "source": "ai-inferred",
          "confidence": 0.4
        }
      ],
      "why": "Antigravity: a question arrives as plain chat text, so Needs you and the phone show nothing.",
      "rationale": "New issue from the harness check of PAN-8359, placed after PAN-8367 because the person can still read the question in the chat. It is not proved yet that the tool was called.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8344",
      "rank": 92,
      "size": "M",
      "importance": "medium",
      "score": 58,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "conversation-runtime",
          "source": "ai-inferred",
          "confidence": 0.8
        },
        {
          "zone": "mcp-surface",
          "source": "ai-inferred",
          "confidence": 0.4
        },
        {
          "zone": "terminal-delivery",
          "source": "ai-inferred",
          "confidence": 0.6
        }
      ],
      "why": "Stop only the running turn of a Claude Code or Codex conversation, as with Pi.",
      "rationale": "Rank held. PAN-8345, which repaired the stop door for Herdr, is closed, so nothing holds this issue. It concerns the two most used programs, but the body says that it is not urgent.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5962",
      "rank": 93,
      "size": "S",
      "importance": "medium",
      "score": 58,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "session-vault",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "vault-service: a cycle that resumes after stopVaultService recreates and starts a sync loop, which later runs beside the new one.",
      "rationale": "New, reproduced race found while planning PAN-5953: a leaked loop runs duplicate vault syncs after a restart. Small fix with a ready regression test, but no label and limited blast radius, so medium.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4708",
      "rank": 94,
      "size": "M",
      "importance": "high",
      "score": 74,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [],
      "why": "docs.json nav is a hot file: concurrent docs PRs conflict, each costing a merge-main and re-review. Pick a fix option first.",
      "rationale": "New substrate-improvement issue, the second hot-file conflict source after in-pipeline PAN-4697; on 2026-11-01 it forced merge-main cycles and fresh head reviews on three PRs. It takes the free rank 27 beside its sibling so no other node moves, and it stays needs-refinement because the body asks for a decision among three fixes (frontmatter-generated nav, per-group fragments, JSON merge driver) before work starts. PAN-7239, which handled generated files that cause such conflicts, has closed, so check what it left for docs.json first.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6124",
      "rank": 95,
      "size": "M",
      "importance": "high",
      "score": 60,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "browser-host",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Low-severity browser-stream follow-ups after PAN-6038: prompt focus, unbounded input, viewer caps. Item 6 must land before P6 agent access.",
      "rationale": "New issue: the findings are low severity while /ws/browser stays admin-only, but item 6 is a precondition for PAN-6042 (agent browser control), so it ranks in the substrate band below the pipeline-blocking fixes.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6303",
      "rank": 96,
      "size": "S",
      "importance": "high",
      "score": 52,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "order-books",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Order-book read tools pass ?project=, so an agent can read any project's order books; scope to the caller or document it.",
      "rationale": "New PAN-6231 follow-up with a substrate label. The body rates it low risk (sequencing metadata only) and allows documenting it as intended, so it sits with the other minor hardening at 30.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6333",
      "rank": 97,
      "size": "XS",
      "importance": "medium",
      "score": 48,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "anywhere-account",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Pin that the sign-in confirm endpoint rejects a request with no Origin header; behavior is correct today, only the test is missing.",
      "rationale": "New test-only follow-up from #6314: the behavior already holds, so it is a cheap regression guard ranked below the functional audit fixes.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3566",
      "rank": 98,
      "size": "XS",
      "importance": "critical",
      "score": 92,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "agent-liveness",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "reload-deploy",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "review-pipeline",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Test-role launcher execs claude with no user prompt, so the role boots an idle REPL — the deterministic producer of zombie test agents.",
      "rationale": "New this pass and the highest-leverage fix in the batch: the test-role launcher's final exec has no -p, no positional prompt and no piped stdin, so the role boots an interactive REPL and never takes a turn. That single missing argument is the deterministic producer of the zombie test agents tracked in PAN-2706, PAN-3563 and PAN-3274 — three separate hardening issues chasing one root cause. Reproduced across eight session IDs, so there is no diagnosis left to do.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3050",
      "rank": 99,
      "size": "S",
      "importance": "high",
      "score": 78,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "post-merge-closeout",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Reaper's full-stack tier never fires for any project: it JSON-parses Docker's label string, so compose project is always undefined.",
      "rationale": "Raised from 205: a 2026-11-23 comment found the 2h full-stack reap tier inert for every project (labels mis-parsed), feeding today's gate-queue memory starvation (PAN-5621). Fix is small but turns on stopping postgres/redis, so it needs its own review.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5537",
      "rank": 100,
      "size": "M",
      "importance": "high",
      "score": 78,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "review-pipeline",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Nothing emits review.approved, so the test role and browser UAT never run after review approval; re-emit it or retire the step.",
      "rationale": "New pipeline bug found while planning PAN-5468: the review.approved event has no producer, so the reactive test-role dispatch is dead and the failed-UAT merge block can never fire. CI tests still gate merge, so it is high rather than critical. It sits beside PAN-3566 (test-role launcher boots an idle REPL), since both must be fixed before the test role does anything; the plan agent picks between re-emitting the event and retiring the step.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6064",
      "rank": 101,
      "size": "S",
      "importance": "high",
      "score": 60,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "browser-host",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Browser host (merged #6061): orphan-Chromium cleanup kills by args substring and the host lock is not atomic.",
      "rationale": "Raised from 106 to 33 because its dependency PAN-6037 merged (#6061): the unsafe process kill and non-atomic lock are now live on main, so this small substrate fix joins the other small substrate bugs.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6120",
      "rank": 102,
      "size": "M",
      "importance": "high",
      "score": 60,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "acp-harness",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "agent-liveness",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "plan-usage",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "PAN-6057 follow-ups: Cancel scope, staggered resumes with PSI check, ACP 429 over-detection, deacon nudge overlap; S4 merged.",
      "rationale": "Rank held at 33; PAN-6057 merged (#6104, verifying on main), so its follow-ups no longer wait on it and are startable now.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6119",
      "rank": 103,
      "size": "S",
      "importance": "high",
      "score": 58,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "codex-runtime",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "plan-usage",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "reload-deploy",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "PAN-6058 review follow-ups: idle-check vs restart race kills a starting turn; Codex login identity falls back to literal 'oauth'.",
      "rationale": "PAN-6058 merged (#6108), so its dependency is dropped and the follow-up is workable now; rank held at 33.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3524",
      "rank": 104,
      "size": "M",
      "importance": "critical",
      "score": 90,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [
        {
          "zone": "agent-liveness",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "review-pipeline",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "verification-gates",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "A server-owned --changed verification loop relaunches through deacon freeze, review abort, pause and operator stop; peaked at 78 workers.",
      "rationale": "Triage: verify the --changed verification-loop relaunch against deacon-lite's smaller suppression surface. Kept in the critical band: an unstoppable server-owned test loop is the worst kind of runaway.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3946",
      "rank": 105,
      "size": "S",
      "importance": "critical",
      "score": 84,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "review-pipeline",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Review request treats an APPROVED review on an older commit as \"already passed\"; newer commits ride an old approval",
      "rationale": "Merge-safety bug seen on PR #3933: an approval on fd3334e6 satisfied the request for head ae9d82f0. Approval must count only when its commit_id is the current head; add --force as the explicit override.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5632",
      "rank": 106,
      "size": "S",
      "importance": "high",
      "score": 78,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "verification-gates",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Verification calls a target-branch merge with extra edits synced, so a pass is adopted for unverified edits; compare merge-tree.",
      "rationale": "New issue from CodeRabbit on PR #5631: classifyRepoHead trusts merge parents and ignores the tree, so the verification gate can adopt a pass for a head whose extra edits nothing verified. Small, well-specified fix with named tests; ranked beside PAN-3946, the same class of stale-verdict head-identity gap.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2954",
      "rank": 107,
      "size": "XS",
      "importance": "critical",
      "score": 90,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "agent-liveness",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "gitlab-forge",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "post-merge-closeout",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "postMergeLifecycle refuses GitLab projects",
      "rationale": "Dependency cleared: PAN-2882 (the missing GitLab merged-MR oracle this blocked on) closed since the last pass, so postMergeLifecycle's GitLab refusal is now directly workable. Re-ranked up from 67 to sit with the other unblocked critical merge-path fixes.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6571",
      "rank": 108,
      "size": "S",
      "importance": "high",
      "score": 72,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "backlog-sequencer",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Backlog sequencer takes process.cwd() as project root, so a dashboard run from a workspace commits sequence.md to its feature branch.",
      "rationale": "New bug in pipeline machinery: plan-home resolution from cwd writes planning commits onto feature branches, so it ranks with other high-impact substrate fixes.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8106",
      "rank": 109,
      "size": "XS",
      "importance": "medium",
      "score": 62,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "backlog-sequencer",
          "source": "ai-inferred",
          "confidence": 0.9
        }
      ],
      "why": "Decided by the owner: one automatic sequencer pass a day instead of every 4 hours; saves about 7 dollars a day.",
      "rationale": "New issue with a decision already made and one constant to change. New issues must stay startable for a whole day between two passes.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6023",
      "rank": 110,
      "size": "S",
      "importance": "high",
      "score": 76,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "setup-onboarding",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Fresh install: first Claude Code agent stalls on the first-run trust screen while the dashboard reports ready; prompt never lands.",
      "rationale": "New issue: the default harness wedges silently on a new user's first agent, so it ranks well above its Codex twin PAN-2416 and alongside the choice-menu freeze class.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6091",
      "rank": 111,
      "size": "M",
      "importance": "medium",
      "score": 62,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "codex-runtime",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "costs",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "events.jsonl has 180,777 byte-identical duplicate rows (~$12.4k phantom); archive append is not idempotent across processes",
      "rationale": "PAN-6090 merged (#6100), so the dedup repair is unblocked; rank held at 41: make the archive append idempotent, then run the one-off repair.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-7211",
      "rank": 112,
      "size": "S",
      "importance": "medium",
      "score": 58,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "agent-hooks",
          "source": "ai-inferred",
          "confidence": 0.8
        },
        {
          "zone": "costs",
          "source": "ai-inferred",
          "confidence": 0.9
        }
      ],
      "why": "A turn's last message is recorded late or never: the Stop hook records no cost. The time stamp part is fixed on main.",
      "rationale": "Moved down from 63 because PAN-7828 (#7832) already gives each row the time of its transcript line, so spend no longer lands on the wrong day. The Stop hook and the stream cursor, which can skip rows with an older time, are still open; PAN-4544 is merged and changed the same route, and PAN-8366 is about the same cursor.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8115",
      "rank": 113,
      "size": "S",
      "importance": "high",
      "score": 66,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "memory",
          "source": "ai-inferred",
          "confidence": 0.8
        }
      ],
      "why": "The daily cost cap for memory extraction is not read on normal calls; a fixed 5 dollars counts instead.",
      "rationale": "New issue. Found by the memory review PAN-8110. A spending limit that a person sets has no effect, so it goes with the cost repairs.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6025",
      "rank": 114,
      "size": "S",
      "importance": "high",
      "score": 70,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "setup-onboarding",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Fresh install shows a red Linear 'API key not found' error because the built-in default sets trackers.primary to linear.",
      "rationale": "New issue: every fresh install shows a false red tracker error from a one-line default; small fix with large first-run impact, sibling of PAN-4629.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4240",
      "rank": 115,
      "size": "S",
      "importance": "critical",
      "score": 88,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "agent-liveness",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "post-merge-closeout",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "spanning-members",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Reaper rm -rf's workspaces of closed issues: unmerged polyrepo branches, and (Nov 4) untracked evidence after a merged MR.",
      "rationale": "A second incident on 2026-11-04 (MIN-1135) widened the bug: after a merged MR the reaper removed the whole workspace, destroying untracked evidence files and nested worktrees that the merged-branch check never covers. Rank holds at 39 because it is already critical; the fix must now gate on untracked/nested content, not only branch merge state.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3565",
      "rank": 116,
      "size": "M",
      "importance": "critical",
      "score": 88,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "agent-liveness",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "review-pipeline",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "terminal-delivery",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Failed review spawn wedges 'starting', and an all-lanes infra failure is synthesized as a real CHANGES REQUESTED verdict.",
      "rationale": "New this pass. Three review-lifecycle defects, one of them severe: when all four reviewer lanes died at spawn on a record lock, the supervisor wrote a synthesis declaring CHANGES REQUESTED with every lane marked failed — an infrastructure flake recorded as a real code verdict. It was caught only because a human was watching live. Same integrity family as PAN-3283 and PAN-2746.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3554",
      "rank": 117,
      "size": "M",
      "importance": "critical",
      "score": 88,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [
        {
          "zone": "ci-workflows",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Red main has no mechanical owner: it hid for ~5h because the merge gate renders red main as an empty queue, not an alarm.",
      "rationale": "New this pass. Main stayed red for about five hours because nothing owns the state 'the latest main-push CI run failed' — no needs-you, no activity entry, no strike recommendation. The failure actively hides itself: the merge gate renders red main as an empty eligible set, so the operator sees a quiet queue rather than an alarm. Detection must not depend on the flywheel being awake, since it frequently is not. Condition changed after the PAN-3917 cut: the merge gate that rendered red main as an empty queue was deleted by the cut; red-main ownership still needs a home — re-scope.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6132",
      "rank": 118,
      "size": "L",
      "importance": "high",
      "score": 62,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "agent-isolation",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Isolation stays off until a sandboxed agent runs plan to merge-main with zero operator prompts; needs an E2E test over SSH remotes.",
      "rationale": "Rank unchanged: PAN-6129 closed as not reproducible (resume already rebuilds the policy), so no listed dependency remains; isolation stays off, so this does not block the pipeline today.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4241",
      "rank": 119,
      "size": "XS",
      "importance": "high",
      "score": 80,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "spanning-members",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "computeWorkspaceRepoRoots joins an absolute repoPath, so polyrepo repos named unlike their path (fe/frontend) are skipped by pan task done.",
      "rationale": "New this pass. computeWorkspaceRepoRoots builds its fallback candidate by joining the workspace path with an absolute repoPath, so any polyrepo repo whose configured name differs from its directory is never found. That makes pan task done refuse valid Item trailers and also affects head snapshots and merge completeness for MYN. The fix is a one-line candidate change plus a test, and a symlink workaround exists, so it ranks high rather than critical.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-7360",
      "rank": 120,
      "size": "M",
      "importance": "medium",
      "score": 56,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [
        {
          "zone": "ci-workflows",
          "source": "ai-inferred",
          "confidence": 0.9
        }
      ],
      "why": "Skip 3 frontend shards when nothing they import changed. First measure PAN-7336 over 2 working days and 40 CI runs, then decide.",
      "rationale": "Rank held. PAN-7336 merged on 2026-12-24, so the link to it is gone, but the body still asks for at least two working days and 40 finished CI runs of measurement before the decision about the frontend shards, so it keeps needs-refinement. The path list must be computed from the imports, or it would skip tests that a change can break.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5167",
      "rank": 121,
      "size": "S",
      "importance": "critical",
      "score": 88,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "github-api",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "post-merge-closeout",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Post-merge lifecycle refuses forever on one transient GitHub fetch failure; agent stays running and close-out is blocked.",
      "rationale": "New substrate bug placed in a freed critical-tier slot. One transient fetch failure leaves a merged issue in_review with a live agent and needs manual kill plus pan close --force, the same failure class as PAN-4675.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6083",
      "rank": 122,
      "size": "M",
      "importance": "high",
      "score": 76,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "post-merge-closeout",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "spanning-members",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Polyrepo close-out rm -r's the wrapper after git worktree remove fails, leaving stale worktree entries in every member repo.",
      "rationale": "New substrate issue. Every MYN close-out on 2026-12-05 left prunable worktree entries in four member repos, keeping branches marked checked out. The cause and fix are named in teardown-workspace.ts with tests, so it sits beside the polyrepo reaper bugs PAN-4240 and PAN-4241.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3085",
      "rank": 123,
      "size": "XS",
      "importance": "critical",
      "score": 88,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [
        {
          "zone": "agent-liveness",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "review-pipeline",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Review feedback is written to .overdeck/feedback but agents and the deacon merge gate are pointed at a nonexistent .pan/feedback.",
      "rationale": "New this pass and a one-line class of defect with outsized cost. Review feedback is written to the resolved .overdeck/feedback directory but the path handed to the work agent is a hardcoded .pan/feedback that no longer exists after the rebrand, and the deacon merge gate reads the same dead path. Agents are told to fix findings they cannot find, and the gate counts zero feedback files no matter how many exist. Condition changed after the PAN-3917 cut: the deacon merge gate is gone; only the agent-side .pan/feedback path pointer remains to verify — re-scope.",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-3653",
      "rank": 124,
      "size": "M",
      "importance": "critical",
      "score": 86,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "ci-workflows",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "swarm-strike",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "A strike blocked on red main has no owner that wakes it when main goes green; the session stays alive so recover refuses it.",
      "rationale": "New this pass, labelled blocks-main. A strike that correctly stops because its gate is blocked by red main has no owner that wakes it when main goes green: the session stays alive, so liveness calls it healthy and pan recover refuses with 'already has a live harness runtime'. The urgent path exists precisely to unblock the pipeline fast, so a strike that silently idles through the clearing of its own blocker defeats the mechanism.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6082",
      "rank": 125,
      "size": "M",
      "importance": "high",
      "score": 72,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "gitlab-forge",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "post-merge-closeout",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "DoD gate never reads a GitLab MR's merge commit, so close-out skips rows 6 (on main) and 8 (deployed) for every GitLab issue.",
      "rationale": "New substrate issue. Close-out on GitLab projects (all of MYN) cannot verify main containment or deploy, so the evidence goes into Linear by hand. The fix is scoped to dod-gate.ts with tests, and it sits beside PAN-2954, the other GitLab post-merge gap.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3805",
      "rank": 126,
      "size": "S",
      "importance": "critical",
      "score": 86,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [
        {
          "zone": "codex-runtime",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Codex idle poke spawns codex exec instead of the app-server door; failed sends still tick the counter and pause healthy agents",
      "rationale": "Idle remediation is now deacon-lite nudge routines; triage asks to verify the Codex app-server delivery bypass against that implementation. The persistent-session invariant still forbids codex exec; rank held.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5139",
      "rank": 127,
      "size": "M",
      "importance": "critical",
      "score": 86,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "reload-deploy",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "pan reload refuses both generations when the pan shim points at the non-live generation; deploys stall.",
      "rationale": "New substrate bug placed in a freed critical-tier slot. Any launch from the non-live generation repoints the shim, after which every pan reload refuses, so merged fixes stop shipping.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3560",
      "rank": 128,
      "size": "M",
      "importance": "critical",
      "score": 86,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "review-pipeline",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "terminal-delivery",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "PTY supervisor overloads under concurrent review convoys; fleet-wide 502 'input echo confirmation failed' kills resumes and feedback.",
      "rationale": "New this pass. Under concurrent review convoys the PTY supervisor returns 502 'input echo confirmation failed' fleet-wide, so no agent can be booted or re-booted and pipeline feedback delivery fails while load is high — confirmed across at least six unrelated agents in one hour. Delivery failing exactly when the pipeline is busiest is what turns a load spike into a stall.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4439",
      "rank": 129,
      "size": "S",
      "importance": "high",
      "score": 84,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "anywhere-account",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "ci-workflows",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "github-api",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "CI relay has no backstop for webhooks missed during pan reload; red test jobs never reach the agent, PRs stall",
      "rationale": "New issue. The polling backstop for the CI failure relay was deleted in the Cut, so a check that completes while the dashboard reloads is never relayed and the PR stalls. Reloads are frequent, and its stated dependency PAN-4432 has closed, so it ranks high in the pipeline block.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3500",
      "rank": 130,
      "size": "S",
      "importance": "critical",
      "score": 86,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "review-pipeline",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "A review sub-role edited seven tracked files after writing its report and the changes were auto-committed into the feature history.",
      "rationale": "New this pass. A review sub-role that had already written its report was resumed by a later message and edited seven tracked files, and pan start --fresh then auto-committed those reviewer-owned changes into the feature history during sync-main. Review isolation is currently prompt-level only; it has to be mechanical, because a contaminated branch is very hard to detect after the fact.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3313",
      "rank": 131,
      "size": "S",
      "importance": "critical",
      "score": 86,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "cliproxy",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "A transient upstream stream error benches CLIProxy's only auth: ~70% of GPT-routed inference 503s with a message that blames credentials.",
      "rationale": "New this pass. A transient upstream stream error benches CLIProxy's only auth entry, so every GPT-routed request returns 503 auth_unavailable until an internal cooldown lapses — 35 failures against 14 successes in one hour, with valid credentials throughout. The message reads as 'your credentials are gone' and sends the operator to re-authenticate, which fixes nothing. Every GPT-routed agent on the machine is affected at once.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4391",
      "rank": 132,
      "size": "S",
      "importance": "high",
      "score": 80,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "spanning-members",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "pan worker run fails in polyrepo workspaces because the root is not a git repo; delegation is broken for MYN",
      "rationale": "New issue. Worker delegation is the supported path for sub-tasks, and it fails outright in every polyrepo workspace, so MYN issues cannot delegate without a manual --cwd workaround. Polyrepo correctness bugs sit in the high band in this sequence.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2706",
      "rank": 133,
      "size": "M",
      "importance": "high",
      "score": 84,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [],
      "why": "Ghost test sessions absorb every test dispatch",
      "rationale": "Triage: verify whether a never-kicked-off test session can still absorb dispatch under the current liveness model. Rank held.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5228",
      "rank": 134,
      "size": "S",
      "importance": "high",
      "score": 82,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "pipeline-state",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "review-pipeline",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Advisory CodeRabbit journal entries land last and hide stalled reviews from recoverStalledReviews and other last-entry readers.",
      "rationale": "New pipeline bug placed in a freed critical-tier slot. Reviews whose reviewers die after a CodeRabbit post are never re-dispatched, and PAN-5218 widened the masking.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5661",
      "rank": 135,
      "size": "S",
      "importance": "high",
      "score": 72,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "flywheel",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "needs-you",
          "source": "ai-inferred",
          "confidence": 0.6
        }
      ],
      "why": "Issue panel now says when a question is waiting (PAN-7201, #7224). Verify, then fix 'Planning what to build' on idle unplanned issues.",
      "rationale": "Rank held. PAN-7201 has closed, and on main StatusNarrative.tsx takes an 'asked' flag that cites this issue, so the panel no longer says 'Nothing needs you yet' when a question waits. Check that Flywheel items set it. The other half is still open: an idle issue without a plan still reads 'Planning what to build'.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8158",
      "rank": 136,
      "size": "XL",
      "importance": "high",
      "score": 68,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "Epic: the first hour. Install, sign in to one AI account, create something, without a terminal, on every system.",
      "rationale": "Rank held. PAN-8320, the last step of the first hour, and PAN-8540, the page that could stay on \"Making your game…\", are both closed. The older children on install and setup are the open part.",
      "gate": "auto",
      "planning": "auto",
      "isEpic": true
    },
    {
      "issue": "PAN-5823",
      "rank": 137,
      "size": "S",
      "importance": "high",
      "score": 70,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "pan hygiene --fix-safe deletes remote branches by name match alone; check tip equals merged headRefOid before deleting.",
      "rationale": "New bug found reviewing the PAN-5698 follow-up: the remote branch delete can drop unmerged commits. Destructive and small, so it takes the slot the closed PAN-5698 left at 68.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4550",
      "rank": 138,
      "size": "XS",
      "importance": "medium",
      "score": 64,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "Two unit tests read host state (DASHSCOPE_BASE_URL, git-ignored .map files), so pan release check reports false reds locally",
      "rationale": "Found cutting v0.65.0: CI was green but the local release check failed on two host-dependent tests. XS fix that removes false reds from the release verb, so it sits above routine medium work.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3532",
      "rank": 139,
      "size": "S",
      "importance": "medium",
      "score": 58,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "ci-workflows",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Cleanup after PAN-7175: repair the 8 excluded frontend test files and delete the old subset list. PAN-7175 is on main: unblocked.",
      "rationale": "Rank held. PAN-7175 merged on 2026-12-24 (#7244), so CI runs every other frontend test file and nothing holds this cleanup back. What is left is to repair the 8 files in the exclusion list and delete the old subset list.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4566",
      "rank": 140,
      "size": "S",
      "importance": "high",
      "score": 72,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "reload-deploy",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "A failed replayEvents leaves the coordinator un-bootstrapped; tab defers live events with no banner. PAN-4559 fallback has landed.",
      "rationale": "Rank held at 63 but now unblocked: PAN-4559 closed, so the snapshot fallback this fix routes failures to is on main and work can start.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5653",
      "rank": 141,
      "size": "S",
      "importance": "high",
      "score": 62,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "3 CodeRabbit findings on merged PAN-5648; 2 Major: stack lock does not fence a stale holder, file-lock release can delete a new lock.",
      "rationale": "New CodeRabbit follow-up on the just-merged PAN-5648 stack-lock fixes. Two Major findings are lock races in the shared file-lock and stack lock that guard container stop/restore, so it ranks beside its parent as high-importance substrate hardening.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-7118",
      "rank": 142,
      "size": "L",
      "importance": "medium",
      "score": 56,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [
        {
          "zone": "spanning-members",
          "source": "ai-inferred",
          "confidence": 0.9
        },
        {
          "zone": "ticket-workspace-page",
          "source": "ai-inferred",
          "confidence": 0.7
        }
      ],
      "why": "A ticket holds one PR per project, so a second PR in a repo is left out of its merge count and close. PAN-6979 has merged: unblocked.",
      "rationale": "Rank held. PAN-6979 merged as #7125, so the gather panel this issue changes is on main and the dependency is dropped. The record shape, the migration and the acceptance tests are still open.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-7111",
      "rank": 143,
      "size": "M",
      "importance": "medium",
      "score": 52,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "resources-page",
          "source": "ai-inferred",
          "confidence": 0.9
        }
      ],
      "why": "Resources body scrolls +288 px at 480 px and hides 41 controls; tested container-query design. PAN-7060's sweep helper is on main.",
      "rationale": "Rank held: PR #7129 for PAN-7060 has merged with the sweep helper this test uses, so the dependency is dropped. Resources is the worst page of that audit and the design was tested on the live page.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4552",
      "rank": 144,
      "size": "M",
      "importance": "high",
      "score": 68,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "setup-onboarding",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Fresh-host setup errors still say 'edit config'/'run X'; audit each to auto-fix or one click, and find other first-launch dialogs",
      "rationale": "Raised because the new epic PAN-8158 names it as part of the first hour: two first starts failed with errors that told the user to run a command or edit a file.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8022",
      "rank": 145,
      "size": "S",
      "importance": "medium",
      "score": 58,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "needs-you",
          "source": "ai-inferred",
          "confidence": 0.9
        }
      ],
      "why": "File paths in a Needs you question are plain text; make them links with the usual right-click menu.",
      "rationale": "New issue, asked for by the operator after a real question. The cause and the two files are named and the component to reuse exists.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8100",
      "rank": 146,
      "size": "S",
      "importance": "medium",
      "score": 58,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "composer-chat",
          "source": "ai-inferred",
          "confidence": 0.6
        }
      ],
      "why": "Links to sandbox:/mnt/data files in a conversation look clickable but do nothing; old messages are hit too.",
      "rationale": "New issue, placed beside PAN-8022, the other work on file links. The operator met it repeatedly over several days, and the cause is found and reproduced. The fix must keep the file permission checks.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8181",
      "rank": 147,
      "size": "XS",
      "importance": "medium",
      "score": 58,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "conversation-runtime",
          "source": "ai-inferred",
          "confidence": 0.4
        }
      ],
      "why": "A background command ended with TaskStop stays \"running\" above the composer for 30 minutes. Cause and fix are named.",
      "rationale": "New issue, placed with the other small conversation faults. The report names the missing record, the file and the tests, so it is quick to build. The false row looks like something that is stuck and costs money.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-7133",
      "rank": 148,
      "size": "S",
      "importance": "medium",
      "score": 54,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "order-books",
          "source": "ai-inferred",
          "confidence": 0.9
        }
      ],
      "why": "On touch, a tap on an order-book issue title can fire Remove with no confirmation. The PAN-7060 markup that causes it is on main.",
      "rationale": "Rank held: PR #7129 for PAN-7060 has merged, so the accidental Remove is now live on main and the fix no longer waits for that markup.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-7070",
      "rank": 149,
      "size": "S",
      "importance": "medium",
      "score": 50,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "top-bar",
          "source": "ai-inferred",
          "confidence": 0.8
        }
      ],
      "why": "Top bar exception chips keep full text at 768-1279 px and squeeze the crumb to 0-11 px; make them compact. Now unblocked.",
      "rationale": "Rank held. PAN-6977 merged in #7071, so the crumb change and the responsive spec this extends are on main; it only shows while an exception chip is visible.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5193",
      "rank": 150,
      "size": "XS",
      "importance": "high",
      "score": 80,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "xbrief-planning",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "PRD-first gate reads a short main stub before the full workspace draft and refuses finalize for epic children.",
      "rationale": "New planning bug placed in a freed high-tier slot. It blocks pan plan finalize for every epic child with a stub draft on main; the fix is a candidate-order change plus one test.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8112",
      "rank": 151,
      "size": "M",
      "importance": "high",
      "score": 72,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "memory",
          "source": "ai-inferred",
          "confidence": 0.85
        }
      ],
      "why": "Memory is written under folder names, but doctor, search and the dashboard read by workspace ID: all 2,780 records differ.",
      "rationale": "New issue, first of the capture repairs. Found by the memory review PAN-8110. Records exist, but most readers cannot find them, so other memory repairs show little until this one lands.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8113",
      "rank": 152,
      "size": "S",
      "importance": "high",
      "score": 70,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "memory",
          "source": "ai-inferred",
          "confidence": 0.8
        }
      ],
      "why": "Memory drops Claude user messages stored as plain text, which is most of them (3,038 against 97).",
      "rationale": "New issue. Found by the memory review PAN-8110. Memory loses what the person said; the change itself is small.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8118",
      "rank": 153,
      "size": "S",
      "importance": "high",
      "score": 70,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "codex-runtime",
          "source": "ai-inferred",
          "confidence": 0.3
        },
        {
          "zone": "memory",
          "source": "ai-inferred",
          "confidence": 0.8
        }
      ],
      "why": "The Codex memory reader finds no turns in present transcripts: 0 of 974 messages in 50 files.",
      "rationale": "New issue. Found by the memory review PAN-8110. Nothing at all is remembered from Codex sessions at present.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2940",
      "rank": 154,
      "size": "M",
      "importance": "critical",
      "score": 92,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "ci-workflows",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Three red-mains in one day from direct-push series bypassing PR CI",
      "rationale": "Three red-mains in one day from direct-push series bypassing PR CI — conversations need a pre-merge CI surface.",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-8534",
      "rank": 155,
      "size": "S",
      "importance": "high",
      "score": 62,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "pipeline-state",
          "source": "ai-inferred",
          "confidence": 0.4
        },
        {
          "zone": "review-pipeline",
          "source": "ai-inferred",
          "confidence": 0.4
        }
      ],
      "why": "A failed CI check other than the test job starts the work agent without waiting for free memory. Left over from PAN-8472.",
      "rationale": "New issue, placed beside PAN-8472, which merged the rule for all other feedback. This one path still goes around the memory check, so an agent can start on a machine that is already full.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6193",
      "rank": 156,
      "size": "M",
      "importance": "high",
      "score": 60,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "deft-sageox",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "11 CodeRabbit findings (7 Major) on merged PAN-4593 Semgrep Platform: token leaks to child envs, secret-redaction YAML gaps.",
      "rationale": "New auto-filed follow-up: the merged Semgrep Platform tier can pass the Platform token into agent child processes and the redaction scan misses valid YAML forms, so this security follow-up sits with similar Major CodeRabbit follow-ups (PAN-5653) in the active top tier.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3708",
      "rank": 157,
      "size": "M",
      "importance": "critical",
      "score": 84,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "spanning-members",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "swarm-strike",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "pan strike dies at git worktree list on a polyrepo wrapper — the urgent-strike escape hatch is unavailable for MYN-class projects.",
      "rationale": "Rank held. Its duplicate PAN-3040 has closed, so this is the one open issue for the defect. pan strike runs git worktree list at a polyrepo wrapper root, which is not a Git repository, so the urgent path is missing for such projects. pan swarm already understands nested repositories; strike must use the same inventory.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3605",
      "rank": 158,
      "size": "XS",
      "importance": "high",
      "score": 84,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "Supply chain: lint-effect-diagnostics npx fell back to the registry and ran a squatted unscoped package; pin the scoped local bin.",
      "rationale": "New this pass and the only supply-chain finding in the batch. A stale node_modules made npx fall back to the registry, where the unscoped effect-language-service name is claimed by a third party, and npm installed and executed it non-interactively. The payload was benign this time; the name stays third-party-controlled, so a malicious patch release would run on any machine in the same state. The fix is small and the downside is unbounded.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5133",
      "rank": 159,
      "size": "M",
      "importance": "high",
      "score": 78,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "pan pause cannot hold a planned issue whose deferred work-agent start is retried; no operator door to stop it.",
      "rationale": "New substrate bug placed in a freed high-tier slot. Under memory pressure the operator has no supported way to stop a deferred start, and the Flywheel had to write the journal directly.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4792",
      "rank": 160,
      "size": "S",
      "importance": "high",
      "score": 72,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "terminal-delivery",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Paste guard only knows numbered menus; a failed paste presses Enter into unnumbered selects, silently setting defaultMode=auto.",
      "rationale": "New bug found while planning PAN-4738: the tmux paste guard misses Claude Code's unnumbered select dialogs, so a failed paste's fallback Enter can answer them, including a silent permission-mode change. PAN-4738 removes the one known trigger on Fly, so it ranks with the high-tier delivery bugs rather than the top tier.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8533",
      "rank": 161,
      "size": "M",
      "importance": "high",
      "score": 64,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "terminal-delivery",
          "source": "ai-inferred",
          "confidence": 0.8
        }
      ],
      "why": "Windows: an agent sometimes does not start, because its start command is typed before Git Bash is ready.",
      "rationale": "New issue, placed beside PAN-4792, another input race. The launch fails only after the 30 s detection limit and a second try normally works. It was seen once in CI and the cause is not proved.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8048",
      "rank": 162,
      "size": "S",
      "importance": "medium",
      "score": 50,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [
        {
          "zone": "connect-integrations",
          "source": "ai-inferred",
          "confidence": 0.8
        }
      ],
      "why": "A trigger hook asks for an event again although its text may stand in the composer. The answer to the sender is undecided.",
      "rationale": "New issue, found while PAN-8045 was planned and placed directly after it. The plan must decide what outside senders are told, because that answer is documented.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3557",
      "rank": 163,
      "size": "S",
      "importance": "critical",
      "score": 84,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "github-api",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "post-merge-closeout",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Post-merge label writes have no retry; a 403 hides a merged issue from the verify-on-main sweep while lifecycle reports success.",
      "rationale": "New this pass. Post-merge label application has no retry, so a rate-limited 403 leaves a merged issue without its verifying-on-main label — and the verify-on-main phase enumerates by that label, which makes the issue invisible to the phase that owns it. Lifecycle reported 'completed' throughout, so nothing noticed for 45 minutes.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3543",
      "rank": 164,
      "size": "S",
      "importance": "critical",
      "score": 84,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "conversation-runtime",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Completed-handoff agents are unstartable: start, --fresh and reset-session all refuse while the refusal itself recommends --fresh.",
      "rationale": "New this pass. A completed-handoff agent owed rework after a blocked verdict cannot be started at all: pan start refuses and recommends --fresh, --fresh gives the identical refusal, and reset-session is refused too because the durable plane reconstructs the session pointer. The refusal message names an action the operator cannot take, which is the self-contradictory-deadlock family PAN-3526 opened.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5808",
      "rank": 165,
      "size": "M",
      "importance": "high",
      "score": 68,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "connect-integrations",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Follow-ups to the merged #5696 tracker-text trust fix: Linear/Jira author mapping, discussion sync, App identity, titles, docs.",
      "rationale": "PAN-5696 merged in PR #5806, so this follow-up is unblocked and moves up one rank into the slot PAN-5696 left.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8570",
      "rank": 166,
      "size": "M",
      "importance": "medium",
      "score": 54,
      "condition": "ok",
      "dependsOn": [
        "PAN-8565"
      ],
      "zones": [
        {
          "zone": "composer-chat",
          "source": "ai-inferred",
          "confidence": 0.3
        },
        {
          "zone": "model-catalog",
          "source": "ai-inferred",
          "confidence": 0.9
        }
      ],
      "why": "With an xAI key, no model picker lists the Grok models for a conversation. Start after PAN-8565, which changes the same list.",
      "rationale": "New issue, placed with the other recent faults that a user meets. The key works for roles and workers only. The body asks to start after PAN-8565 is on main.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8478",
      "rank": 167,
      "size": "L",
      "importance": "medium",
      "score": 50,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [],
      "why": "Projects that get patches instead of pull requests: keep one list of what was sent and what the maintainer did with it.",
      "rationale": "Rank held. The body is still a request without a design, and it says that it needs one before it is built.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8494",
      "rank": 168,
      "size": "M",
      "importance": "medium",
      "score": 48,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "approval-gate",
          "source": "ai-inferred",
          "confidence": 0.8
        },
        {
          "zone": "conversation-runtime",
          "source": "ai-inferred",
          "confidence": 0.4
        }
      ],
      "why": "Planned messages keep who created them; those of another person wait in To approve. PAN-7886, which it builds on, is merged.",
      "rationale": "Rank held. PAN-7886 is merged and closed, so nothing holds this back. PAN-7886 refuses these requests in the meantime, so nothing gets past the owner.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3314",
      "rank": 169,
      "size": "M",
      "importance": "critical",
      "score": 84,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "One cgroup holds every agent pane, so a single hungry agent inflates the unit and oomd kills the whole fleet — twice now.",
      "rationale": "New this pass. Every agent pane is a child of one transient tmux-server unit, so agent memory is the unit's memory and systemd-oomd's kill decision is all-or-nothing: one hungry agent takes the entire fleet with it. That has now happened twice, the second time killing seven work agents, four strikes and a live review convoy. Blast-radius containment is a different fix from choosing a better victim.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5996",
      "rank": 170,
      "size": "M",
      "importance": "high",
      "score": 66,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "agent-isolation",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Isolated agents still read the operator gh token; mint a repo-scoped push credential per agent, then deny the gh config dir.",
      "rationale": "New security follow-up to PAN-5754 agent isolation: closes the largest residual risk listed in agent-isolation.mdx. Follows PAN-5754 landing.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5636",
      "rank": 171,
      "size": "S",
      "importance": "medium",
      "score": 62,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "composer-chat",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "conversation-runtime",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "workspace-docker",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "UI follow-up to PAN-5633: row state word and composer notice (with Hand off) for failed Codex turns; needs 5633's providerError.kind.",
      "rationale": "New issue split from PAN-5633's PRD (D13); it only reads server fields PAN-5633 adds, so it ranks behind that in-pipeline fix as a small medium-value UI follow-up. Dependencies PAN-5633 closed, so they are dropped from dependsOn; the rank stays because it already reflects the unblocked work.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6159",
      "rank": 172,
      "size": "M",
      "importance": "medium",
      "score": 62,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "skills",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Skills page GET/PUT /api/skills/overrides takes 4-74 s on a busy dashboard (threadpool queueing); 230 ms standalone. Cache the catalog.",
      "rationale": "New measured dashboard latency bug with a clear fix; ranked with other dashboard responsiveness work.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-7987",
      "rank": 173,
      "size": "S",
      "importance": "medium",
      "score": 58,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "The estimate before a paid search reindex hands an unresolved Promise to the page, and its errors are not caught.",
      "rationale": "Rank held. The settings page calls this estimate before a job that can cost money; no paid job is known to have run. PAN-4551, which shared its diagnostics baseline, has merged.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6213",
      "rank": 174,
      "size": "M",
      "importance": "medium",
      "score": 62,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "composer-chat",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "stage-dock",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "workspace-docker",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Stage remounts the visible pane on a split; composer loses focus and the last ~300 ms of typing, including on agent browser_open reveals.",
      "rationale": "New UI bug found in PAN-6042 UAT; placed beside comparable operator-UX bugs (PAN-5636, PAN-6211). Clear cause, repro and expected fix.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5997",
      "rank": 175,
      "size": "M",
      "importance": "medium",
      "score": 58,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "agent-isolation",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Isolated agents can reach any loopback service (CLIProxy, Traefik API); add a port filter that allows only the dashboard port.",
      "rationale": "New security follow-up to PAN-5754: a residual risk with a clear fix (local forwarding proxy), lower exposure than the credential leak in PAN-5996.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3234",
      "rank": 176,
      "size": "S",
      "importance": "critical",
      "score": 84,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [
        {
          "zone": "agent-liveness",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "terminal-delivery",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Agents freeze indefinitely on blocking choice menus and no health surface notices; the detector is wired only to delivery refusal.",
      "rationale": "Triage: verify whether blocking-choice-menu detection is wired to the current liveness/health surface. Rank held.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5642",
      "rank": 177,
      "size": "M",
      "importance": "medium",
      "score": 64,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "review-pipeline",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Plan-action endpoints accept approval without matching toolUseId; a stale dialog can approve a plan the operator never reviewed.",
      "rationale": "New issue: write-side validation gap in both plan-action routes, flagged on PR #5639 (PAN-5604). The fix is concrete (send toolUseId, 409 on mismatch) but CodeRabbit scoped it as heavy; ranked with recent operator-input correctness bugs.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5998",
      "rank": 178,
      "size": "S",
      "importance": "medium",
      "score": 52,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [
        {
          "zone": "agent-isolation",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "anywhere-account",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Uncredentialed loopback requests relayed by a local proxy are judged by the relay; relay identification rule still undecided.",
      "rationale": "New security follow-up to PAN-5754; the body asks for a decision on how relays are identified, so it needs refinement before work.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6002",
      "rank": 179,
      "size": "M",
      "importance": "medium",
      "score": 52,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [
        {
          "zone": "agent-isolation",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Isolated agents can add new top-level files to the shared git dir; a plain deny breaks git, so the fix approach is still open.",
      "rationale": "New security follow-up to PAN-5754 (residual R-13); the body leaves the mechanism open, so it sits beside PAN-5998 as needs-refinement.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6490",
      "rank": 180,
      "size": "S",
      "importance": "medium",
      "score": 50,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "agent-isolation",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Isolation exclude block written to shared info/exclude leaks into a worktree added later; could hide a real .gitmodules from git status.",
      "rationale": "CodeRabbit follow-up from PAN-6162's PR #6488. PAN-6162 has now merged, so its dependency is cleared; the rank stays at 84 because the leak is bounded while isolation is off.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6004",
      "rank": 181,
      "size": "XL",
      "importance": "high",
      "score": 64,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "Epic, isolation layer 2: no operator-authority process runs, installs or builds agent-writable files; layer 1 (#5754) merged.",
      "rationale": "PAN-5754 (isolation layer 1) merged, so this epic's prerequisite is gone; rank holds at 85 with the isolation follow-ups because its children are not yet filed as issues.",
      "gate": "auto",
      "planning": "auto",
      "isEpic": true
    },
    {
      "issue": "PAN-5668",
      "rank": 182,
      "size": "S",
      "importance": "medium",
      "score": 58,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [
        {
          "zone": "conversation-runtime",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Suspected: same-name recreated Codex/ACP/Kimi convs serve old transcript by tmux name; verify, then filter by createdAt",
      "rationale": "New issue found while planning PAN-5665. Non-Claude transcript lookups resolve by tmux session name with a fallback, so a recreated conversation may show the previous run's file until the new one writes; the code sites are named but the bug is unconfirmed, so it is needs-refinement and ranks beside the other medium follow-ups.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3118",
      "rank": 183,
      "size": "S",
      "importance": "critical",
      "score": 84,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [
        {
          "zone": "plan-usage",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "xbrief-planning",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Model-specific quota exhaustion is invisible everywhere but the pane: four planning agents read 'running' at $0.00 with no fallback.",
      "rationale": "Triage: verify \"running at $0.00 with no capacity fallback\" against the current liveness definition. Rank held.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3100",
      "rank": 184,
      "size": "S",
      "importance": "critical",
      "score": 84,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "review-pipeline",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "The test role evaluates the dirty working tree, so a live work agent's uncommitted edits are recorded as the issue's test failure.",
      "rationale": "New this pass. The test role evaluates the workspace working tree rather than the reviewed commit, so a live work agent's in-progress uncommitted edits are counted against the issue — the gate's own artifact diagnosed it exactly, failing on a file the reviewed commit never touched. Combined with PAN-3104, which replays the stale artifact, it becomes a durable trap.",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-4213",
      "rank": 185,
      "size": "M",
      "importance": "high",
      "score": 80,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "merge-door",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "review-pipeline",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Merge-train follow-ups from #4066 (merged): stamp-vs-pin mismatch, reset --keep can strand agent commits, fetch retry, tests",
      "rationale": "Rank held at 82; its dependency closed. PAN-3983 closed 2026-09-25 when PR #4066 merged, so these seven follow-ups now harden code that is on main. Items 2 and 5 are real merge-path correctness hazards: a success status can sit on a head that never landed, and git reset --keep can move an agent commit off its branch. Each item names its file, so the work is well defined and is now startable.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5909",
      "rank": 186,
      "size": "XS",
      "importance": "high",
      "score": 60,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "connect-integrations",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "review-pipeline",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "spanning-members",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Re-review refusal hint omits the dirty polyrepo member; drop a test-only export. PAN-5881 merged, so unblocked.",
      "rationale": "Its parent fix PAN-5881 merged and closed, so the dependency is dropped; rank stays because it already reflects the unblocked follow-up.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6102",
      "rank": 187,
      "size": "S",
      "importance": "high",
      "score": 60,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "plan-usage",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Two plan-usage 401 paths never set httpStatus, so they skip the 6h park and hit providers every 15 min; small fix with tests.",
      "rationale": "PAN-6055 merged (#6096), so this substrate fix is unblocked; lifted from 180 to 91 beside other small unblocked high-importance fixes.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3043",
      "rank": 188,
      "size": "S",
      "importance": "critical",
      "score": 84,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [
        {
          "zone": "acp-harness",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "plan-usage",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Provider health is probed only at spawn, so a mid-run 403 quota refusal leaves an agent 'running' for days holding a slot.",
      "rationale": "Triage: verify days-stale \"running\" against the current liveness definition (idle = stale work activity). Rank held.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1824",
      "rank": 189,
      "size": "S",
      "importance": "high",
      "score": 84,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "ci-workflows",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Fix flaky main CI: fake timers + @slow exclusion for real-timer test family",
      "rationale": "Re-ranked up (prior rank 83, score 78). Four issues filed since the last pass — PAN-3243, PAN-3492, PAN-3520 and PAN-2421 — all trace red or flaky main to real-timer tests under load. This is the shared fix for that family and it is now marked ready, so it should sit with the other CI-integrity work rather than behind it.",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-2932",
      "rank": 190,
      "size": "S",
      "importance": "high",
      "score": 83,
      "condition": "ok",
      "dependsOn": [
        "PAN-2337"
      ],
      "zones": [
        {
          "zone": "agent-liveness",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "reload-deploy",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "intermittent dashboard boot wedge between Cloister start and ReadModel bootstrap leaves :3011 unbound (Bad Gateway) after pan reload",
      "rationale": "Intermittent dashboard boot wedge between Cloister start and ReadModel bootstrap leaves :3011 unbound (502) after pan reload.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6572",
      "rank": 191,
      "size": "S",
      "importance": "high",
      "score": 64,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "pipeline-state",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Pipeline membership rejects projects with only issue_prefixes (Missing issue_prefix), so Linear-routed projects never join the pipeline.",
      "rationale": "New bug: the Linear project question writes issue_prefixes only, so such projects silently get no pipeline membership; ranked beside PAN-5263.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5810",
      "rank": 192,
      "size": "M",
      "importance": "high",
      "score": 62,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [
        {
          "zone": "workspace-docker",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Containerized dashboards still trust every peer on attached networks; needs a decision among 3 options before work.",
      "rationale": "New security follow-up to PAN-5697. A dev or UAT stack dashboard accepts uncredentialed calls from any container on its networks, and that stack holds a GITHUB_TOKEN. The body lists three options with no choice made, so it is needs-refinement and ranks next to PAN-5697.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2337",
      "rank": 193,
      "size": "XS",
      "importance": "critical",
      "score": 90,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "reload-deploy",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "terminal-delivery",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Reload/build atomicity: an in-place \u0060npm run build\u0060 under a live dashboard breaks new PTY-supervisor spawns until restart",
      "rationale": "Reload/build atomicity — an in-place npm run build under a live dashboard breaks new PTY-supervisor chunks.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6026",
      "rank": 194,
      "size": "S",
      "importance": "medium",
      "score": 60,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "conversation-runtime",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Create summary fork and Hand off stay on the original conversation, so follow-ups typed during a slow fork land in the wrong one.",
      "rationale": "New issue: after a fork or handoff the dashboard stays on the source, and messages typed while the fork prepares go to the wrong conversation.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6293",
      "rank": 195,
      "size": "XS",
      "importance": "medium",
      "score": 44,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "mcp-surface",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Read ChatGPT's /mcp refusal entry on a live connect; close if it is the version probe, else fix per spec.",
      "rationale": "PAN-6291 closed, so this live-connect check is no longer blocked; rank held at 98, since it is a medium XS check with no expected code change.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-7221",
      "rank": 196,
      "size": "S",
      "importance": "medium",
      "score": 42,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [
        {
          "zone": "xbrief-planning",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "xbrief-viewer",
          "source": "ai-inferred",
          "confidence": 0.8
        }
      ],
      "why": "The plan viewer's inspection policy does nothing, and changing it edits the finalized spec. Decide: remove it, or make it work.",
      "rationale": "New this pass, placed with the small dashboard fixes. The control misleads, and a change on a branch in work can fail the plan-integrity check, but it blocks nothing as long as nobody uses it. The issue offers two solutions and does not choose one, so it needs refinement.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6384",
      "rank": 197,
      "size": "XS",
      "importance": "medium",
      "score": 44,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "Follow-up to merged PAN-6382: measure PRD document-variant open latency (NFR-1) in a browser; lower the limit if 5 s is missed.",
      "rationale": "Its only dependency, PAN-6382, merged and closed on 2026-12-10, so this XS browser check is now unblocked and moves up beside similar verification tasks.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2957",
      "rank": 198,
      "size": "XS",
      "importance": "high",
      "score": 83,
      "condition": "ok",
      "dependsOn": [
        "PAN-2337"
      ],
      "zones": [
        {
          "zone": "reload-deploy",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "npm run build intermittently produces stale frontend bundles",
      "rationale": "npm run build intermittently produces stale frontend bundles, deploying pre-edit code.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2758",
      "rank": 199,
      "size": "S",
      "importance": "critical",
      "score": 90,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [
        {
          "zone": "agent-liveness",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Provider capacity error silently zombies a spawned agent: willRetry=false, turn reported completed, state stays status=running forever",
      "rationale": "Triage: verify whether a provider-capacity zombie can still read as running under the current liveness definition. Rank held.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2817",
      "rank": 200,
      "size": "M",
      "importance": "high",
      "score": 83,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [
        {
          "zone": "composer-chat",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "review-pipeline",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "workspace-docker",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Idle-at-prompt work/review agents are never redriven: gpt-5.6-sol sessions stop at the composer mid-task and sit for hours",
      "rationale": "Triage: idle-at-prompt redrive is now deacon-lite's stuck-work-nudge routine; verify the composer-freeze detection gap against it. Rank held.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5943",
      "rank": 201,
      "size": "S",
      "importance": "high",
      "score": 55,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "remote-fly",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Sprites exec puts base64 credentials in the WebSocket URL, now on main; move secrets to exec stdin. Needs live stdin-frame check.",
      "rationale": "The Sprites provider (PAN-5838) merged, so credentials in the exec WebSocket URL now ship on main where proxies and logs can capture them. That makes it a live security fix, so it rises to high importance and ranks with the other security work at 103.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6103",
      "rank": 202,
      "size": "S",
      "importance": "high",
      "score": 58,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "costs",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "deduplicateEvents can drop cost lines (malformed/partial, no fsync, rename-window appends); simplest fix deletes the unused route.",
      "rationale": "New substrate data-safety bug from the PAN-6090 review; exposure is low because only an unused, slated-for-deletion route calls it, so it ranks with the other hardening follow-ups rather than near the top.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5936",
      "rank": 203,
      "size": "S",
      "importance": "high",
      "score": 56,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "merge-door",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "review-pipeline",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Hardening follow-up to PAN-5814: swap the review-free .pan/ blocklist for an allowlist in the merge door and pre-sync writer.",
      "rationale": "New substrate-improvement issue, so it gets the high-importance floor. It closes a look-alike folder-name gap that could let a .pan/ path skip review, but the body calls it low-priority hardening, so it sits beside similar small security follow-ups (PAN-5888, PAN-5909) rather than above the pipeline-blocking substrate work.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4269",
      "rank": 204,
      "size": "M",
      "importance": "high",
      "score": 76,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "conversation-runtime",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "desktop-app",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "memory",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "macOS conversations hang on 'Working…'/'waiting for transcript'; governor ruled out, root cause unknown (delivery or transcript find).",
      "rationale": "New since the prior run: conversations that never progress make Overdeck unusable on macOS, so importance is high, but the cause still needs a Mac repro, so it ranks in the high-bug band at the free rank 99 rather than with the pipeline-blocking criticals.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3811",
      "rank": 205,
      "size": "M",
      "importance": "high",
      "score": 78,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "swarm-strike",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "The PAN-3809 emergency strike prunes BuildKit unconditionally; inventory, bounded reclaim door and retention floor are still missing",
      "rationale": "New this pass. Code inspection at the strike head shows disk-pressure-patrol.ts shelling straight to docker builder prune --all --force, with no BuildKit bytes in the canonical inventory, no candidate through the resource reclaim door and no age or size floor. The partial strike is a fine urgent backstop, but closing PAN-3809 on it would quietly drop requirements 1-3. Ranked directly behind its parent so the completion work is not forgotten once the emergency lands. Dropped dependsOn PAN-3809 (closed since the prior run).",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2179",
      "rank": 206,
      "size": "S",
      "importance": "high",
      "score": 82,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [
        {
          "zone": "agent-liveness",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "relaunch can leave a zombie agent",
      "rationale": "Triage: verify the no-kickoff zombie gap against the current liveness definition (stale work activity, not a mirror label). Rank held.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2169",
      "rank": 207,
      "size": "S",
      "importance": "high",
      "score": 82,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [
        {
          "zone": "acp-harness",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "agent-liveness",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "kimi agent silently frozen at 100% ctx (no thrown overflow error) not caught by CONTEXT_OVERFLOW_PATTERNS",
      "rationale": "Triage: now deacon-lite's stuck-work-nudge routine; verify the ctx-saturation heuristic gap against that routine. Rank held.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3697",
      "rank": 208,
      "size": "XS",
      "importance": "high",
      "score": 82,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "reload-deploy",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Deployed dashboard PATH omits Bun, so verification workers hit 'bun: not found' before the required install gate.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3633",
      "rank": 209,
      "size": "S",
      "importance": "high",
      "score": 82,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "swarm-strike",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Strike workspaces spawn without @types, so the contract's own typecheck gate fails and agents abort reporting a false red main.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8509",
      "rank": 210,
      "size": "M",
      "importance": "medium",
      "score": 52,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "mobile-app",
          "source": "ai-inferred",
          "confidence": 0.8
        },
        {
          "zone": "needs-you",
          "source": "ai-inferred",
          "confidence": 0.8
        }
      ],
      "why": "Phone: about seven kinds of Needs-you items only say do it on the desktop. Give them buttons, without more rights for the phone.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8507",
      "rank": 211,
      "size": "M",
      "importance": "medium",
      "score": 46,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "Linear: search and the lists for all, backlog and canceled also load tickets outside the current cycle, only when asked.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8508",
      "rank": 212,
      "size": "M",
      "importance": "medium",
      "score": 44,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "browser-host",
          "source": "ai-inferred",
          "confidence": 0.9
        }
      ],
      "why": "Browser: Always allow for this site when a page opens another app, for one profile, origin and scheme, with a place to undo it.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8520",
      "rank": 213,
      "size": "M",
      "importance": "medium",
      "score": 44,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "connect-integrations",
          "source": "ai-inferred",
          "confidence": 0.4
        },
        {
          "zone": "mcp-surface",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "needs-you",
          "source": "ai-inferred",
          "confidence": 0.6
        }
      ],
      "why": "Remove the Channels permission dialog, its routes and its list. PAN-8474, which removed the bridge that fed them, is merged.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1618",
      "rank": 214,
      "size": "S",
      "importance": "high",
      "score": 81,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "workspace-docker",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Substrate: work-spawn docker-health gate has no autonomous recovery",
      "rationale": "Work-spawn docker-health gate has no autonomous recovery — proposed work cannot auto-start when docker is briefly unhealthy.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3916",
      "rank": 215,
      "size": "M",
      "importance": "high",
      "score": 78,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "conversation-runtime",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "terminal-delivery",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Session pointers go stale after rollover + crash recovery; issue view and pan tell confirmation track a dead transcript",
      "rationale": "Every path that starts a new Claude session for an existing agent must repoint session.id and state.json; today the operator loses their own conversation and pan tell reports false non-delivery.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3900",
      "rank": 216,
      "size": "S",
      "importance": "high",
      "score": 78,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "workspace-docker",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Docker bridge pool exhausted by orphaned workspace networks. PAN-8174 is merged: check what is left, then plan.",
      "rationale": "Rank held. PAN-8174 is closed: stopped stacks now give their network back through one shared function, and each stack gets a subnet of its own. Check whether orphaned networks and every way a worktree is removed still need work.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3793",
      "rank": 217,
      "size": "S",
      "importance": "high",
      "score": 76,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "post-merge-closeout",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "resolveIssuePullRequestRef probes only feature/ and strike/ names, so close-out cannot find a merged PR on a descriptive branch",
      "rationale": "New this pass. PAN-3790 merged cleanly from feature/muse-harness with green CI and a successful deploy, and pan close still reported row 4 missing because neither conventional branch existed; rows 1-3 then could not settle and rows 6/8 lost their merge anchor. Supervised work increasingly uses descriptive branches, so this will recur. The fix is contained: teach the canonical resolver to honour an explicit issue-record PR reference with linked-PR lookup as fallback.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2333",
      "rank": 218,
      "size": "M",
      "importance": "high",
      "score": 81,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "agent-liveness",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "codex-runtime",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "plan-usage",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "feat: handle codex weekly-quota exhaustion gracefully",
      "rationale": "Codex weekly-quota exhaustion has no graceful handling — needs resource alert + downshift/dismiss policy.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5705",
      "rank": 219,
      "size": "S",
      "importance": "high",
      "score": 62,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "review-pipeline",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "AI status review passes its prompt via exec input, which async exec ignores; every review waits 120 s and falls back to the template.",
      "rationale": "New bug found in the PAN-5694 review. The substrate label sets a high floor, but the impact is one dashboard feature that degrades to a static fallback, so it ranks below pipeline blockers. It touches the same code as PAN-5704 and should be fixed alongside it.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4184",
      "rank": 220,
      "size": "S",
      "importance": "high",
      "score": 81,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [
        {
          "zone": "agent-liveness",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "reload-deploy",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "--no-deacon on the host port is refused as a peer after the old server stops, so the escape hatch may leave no dashboard; fix unpicked",
      "rationale": "New issue, placed at free rank 118 beside PAN-3899 (rank 99) on the same restart/boot-gate surface: needs-refinement because the premise is unverified (\"very likely\"), the fix is an undecided two-option choice (support a Deacon-off primary vs refuse --no-deacon up front and correct the skill), and the body bundles a second defect (pan restart --now dropping a running reload's gate flags).",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2763",
      "rank": 221,
      "size": "S",
      "importance": "high",
      "score": 80,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "workspace-docker",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Workspace node_modules is symlinked to the primary repo, breaking test resolution",
      "rationale": "Workspace node_modules is symlinked to the primary repo — the forbidden pattern CLAUDE.md bans; breaks test resolution.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3579",
      "rank": 222,
      "size": "M",
      "importance": "high",
      "score": 80,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "Workspace page Pull/Run/Open and palette activate send no CSRF token, so they 403 now; ~20 more bare-header mutations at risk.",
      "rationale": "Raised from 191: a 2026-11-19 comment found live breakage, not just latent risk. WorkspaceActionBand Pull, Save run command, Run and Files/Editor open hit CSRF-guarded workspace-registry routes without the token, and CommandPalette activate sends no headers, so core workspace-page actions fail for cookie sessions today.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4453",
      "rank": 223,
      "size": "XS",
      "importance": "high",
      "score": 72,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "codex-runtime",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "runtimes/codex.ts uses homedir() not OVERDECK_HOME; isolated homes write thread ids into the real ~/.overdeck",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2106",
      "rank": 224,
      "size": "S",
      "importance": "high",
      "score": 80,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "swarm-strike",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "pan strike workspace setup leaves broken partial workspace + false 'spawned' success (git-lock race)",
      "rationale": "pan strike workspace setup leaves a broken partial workspace + false spawned success on a git-lock race.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-7109",
      "rank": 225,
      "size": "M",
      "importance": "medium",
      "score": 54,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "Write-up and clickable mockup for one effort across several tickets, repos and PRs; no product code until the operator picks.",
      "rationale": "New operator request, placed beside the other mockup-first work (PAN-6396). The output is a design decision that builds on epics, order books and the ticket pages of PAN-6979, so it ships nothing by itself yet.",
      "gate": "auto",
      "planning": "auto",
      "isEpic": true
    },
    {
      "issue": "PAN-2680",
      "rank": 226,
      "size": "M",
      "importance": "high",
      "score": 80,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "post-merge-closeout",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "workspace-docker",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "pan close: Docker teardown silently skips a running stack in multi-repo projects (MYN), aborting close-out",
      "rationale": "pan close Docker teardown silently skips a running stack in multi-repo projects, aborting close-out.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4419",
      "rank": 227,
      "size": "S",
      "importance": "high",
      "score": 72,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [
        {
          "zone": "desktop-app",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "session-vault",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "vault resume could not start claude on native Windows. Merged PAN-8132 finds the real claude.exe: check, then close.",
      "rationale": "Rank held. PAN-4418 is closed, so nothing is left before it. The pull request of PAN-8132 changed vault resume to start the real claude.exe, so check on Windows whether anything is left.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8133",
      "rank": 228,
      "size": "XL",
      "importance": "medium",
      "score": 56,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [
        {
          "zone": "agent-liveness",
          "source": "ai-inferred",
          "confidence": 0.4
        },
        {
          "zone": "verification-gates",
          "source": "ai-inferred",
          "confidence": 0.4
        }
      ],
      "why": "Windows: a .NET and an npm project go from plan to merge. The body says to split it again. PAN-8132 is merged.",
      "rationale": "Rank held. PAN-8132 is closed, so nothing is left before it. The body lists nine separate obstacles and says that it is larger than one pull request, so it needs a split before work.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8134",
      "rank": 229,
      "size": "L",
      "importance": "medium",
      "score": 50,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "anywhere-account",
          "source": "ai-inferred",
          "confidence": 0.7
        },
        {
          "zone": "reload-deploy",
          "source": "ai-inferred",
          "confidence": 0.4
        }
      ],
      "why": "Windows: a linked machine that is up after a restart without a sign-in to the desktop. Its blockers are closed.",
      "rationale": "Rank held. PAN-8132 and the 404 fault PAN-4420 are closed, so nothing named in the body blocks it now. How the server starts without a sign-in is still to be chosen.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8135",
      "rank": 230,
      "size": "L",
      "importance": "medium",
      "score": 50,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "host-memory",
          "source": "ai-inferred",
          "confidence": 0.8
        },
        {
          "zone": "resources-page",
          "source": "ai-inferred",
          "confidence": 0.4
        }
      ],
      "why": "Windows: agents leave room for a program that must never stutter. The memory reader of PAN-8335 is done: can start.",
      "rationale": "Rank held. The plain memory reader came with PAN-8335, which is closed, so nothing holds it back.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3734",
      "rank": 231,
      "size": "S",
      "importance": "high",
      "score": 80,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "spanning-members",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "swarm-strike",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Completed swarm slot reuse can start a new item from a stale polyrepo branch — silent wrong-parent work.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3621",
      "rank": 232,
      "size": "M",
      "importance": "high",
      "score": 80,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "reload-deploy",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "pan start intermittently dies resolving a chunk graph spliced across two builds — importer from primary dist, path in the live generation.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3555",
      "rank": 233,
      "size": "S",
      "importance": "high",
      "score": 80,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "pan start without --fresh silently abandoned an intact 7.5MB warm session, violating the warm-by-default contract.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8070",
      "rank": 234,
      "size": "S",
      "importance": "medium",
      "score": 56,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "release-tooling",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Licence list and built-in audit miss packages that Rolldown merges in (3 seen). Read the sourcemaps instead.",
      "rationale": "Rank held. PAN-7820, which changed the bundler, has merged, so this can start. A package missing from the audit can ship with an unseen advisory, and the licence file is incomplete.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-7917",
      "rank": 235,
      "size": "M",
      "importance": "medium",
      "score": 54,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "dependency-updates",
          "source": "ai-inferred",
          "confidence": 0.4
        }
      ],
      "why": "From April 2027 Apple refuses uploads not built with the iOS 27 SDK. Needs a new Xcode and disk space on the build Mac.",
      "rationale": "New issue, placed beside the Electron update PAN-7821, which also has an outside date. After that date no release of the phone app is possible, but about three months remain.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-7944",
      "rank": 236,
      "size": "M",
      "importance": "medium",
      "score": 56,
      "condition": "ok",
      "dependsOn": [
        "PAN-6335"
      ],
      "zones": [
        {
          "zone": "anywhere-account",
          "source": "ai-inferred",
          "confidence": 0.6
        },
        {
          "zone": "mobile-app",
          "source": "ai-inferred",
          "confidence": 0.8
        }
      ],
      "why": "Phone sign-in, pairing and recovery of a lost connection. PAN-7943 is done; waits for the Android evidence of PAN-6335.",
      "rationale": "Rank held. PAN-7943 has merged and closed, so only PAN-6335 is left before it. A dependable connection is the part of the epic that the operator needs most.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-7946",
      "rank": 237,
      "size": "M",
      "importance": "medium",
      "score": 52,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "approval-gate",
          "source": "ai-inferred",
          "confidence": 0.6
        },
        {
          "zone": "mobile-app",
          "source": "ai-inferred",
          "confidence": 0.8
        }
      ],
      "why": "Phone: answer agents and decide on waiting chat messages in two lists. Its base PAN-7945 is done.",
      "rationale": "Rank held. PAN-7945 has closed, so nothing firm holds it back. It must also show the refusal of PAN-7966 as text.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-7947",
      "rank": 238,
      "size": "M",
      "importance": "medium",
      "score": 50,
      "condition": "ok",
      "dependsOn": [
        "PAN-7944"
      ],
      "zones": [
        {
          "zone": "mobile-app",
          "source": "ai-inferred",
          "confidence": 0.7
        }
      ],
      "why": "Phone: search, group, pin and resume conversations over all machines. After PAN-7944.",
      "rationale": "Rank held. PAN-7945 has closed, so only PAN-7944 is left before it. Starting a task from the phone needs it.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-7961",
      "rank": 239,
      "size": "S",
      "importance": "medium",
      "score": 46,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [],
      "why": "Why TestFlight builds are not visible: build 10 is ready to submit, builds 4-9 miss the export answer. Ask the owner first.",
      "rationale": "Rank held. The body only gained design links and planning detail; the operator must still say which encryption answer was chosen, so it stays open to refinement.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8434",
      "rank": 240,
      "size": "M",
      "importance": "medium",
      "score": 46,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "accessibility",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Accessibility G: with forced colors the Settings switches vanish; reduced motion does not stop spinners; one color-only dot.",
      "rationale": "New repair ticket of the accessibility review PAN-7927, placed beside it. One finding hides the state of every setting for people with forced colors. The check needs a Windows contrast theme.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8429",
      "rank": 241,
      "size": "M",
      "importance": "medium",
      "score": 44,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "accessibility",
          "source": "ai-inferred",
          "confidence": 0.7
        },
        {
          "zone": "stage-dock",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Accessibility B: rows that are buttons hold more buttons, so a screen reader may leave the inner ones out.",
      "rationale": "New repair ticket of the accessibility review PAN-7927, placed beside it. Slower or confusing, but it stops nobody. It changes the markup of rows, board cards and pane tabs.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8433",
      "rank": 242,
      "size": "L",
      "importance": "medium",
      "score": 44,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "accessibility",
          "source": "ai-inferred",
          "confidence": 0.7
        }
      ],
      "why": "Accessibility F: a third of the text ignores the larger browser font, and some buttons are under 24 px.",
      "rationale": "New repair ticket of the accessibility review PAN-7927, placed beside it. Zoom already works, so nobody is stopped. Font sizes in px stand in many files, so the change is wide.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6072",
      "rank": 243,
      "size": "M",
      "importance": "medium",
      "score": 55,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [
        {
          "zone": "lanes",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "pipeline-state",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "xbrief-planning",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "deriveState calls a live planner or planning-only commits 'working', filling Work lane and in-flight slots; contract decision needed.",
      "rationale": "New issue split from PAN-6067. It changes the derived-state contract and in-flight slot counting, and the body leaves the rule open, so it needs a decision before work.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6027",
      "rank": 244,
      "size": "S",
      "importance": "medium",
      "score": 54,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "conversation-runtime",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Handoff document records the installed package dir as the source cwd instead of the conversation's project directory.",
      "rationale": "New issue: handoff documents carry a wrong working directory on global npm installs, misleading the successor; needs a check of where the path comes from.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3498",
      "rank": 245,
      "size": "S",
      "importance": "high",
      "score": 80,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "backlog-sequencer",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "write-sequence pins in-pipeline ranks without renumbering, so the persisted sequence carries duplicate ranks and gaps.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3496",
      "rank": 246,
      "size": "XS",
      "importance": "high",
      "score": 80,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "review-pipeline",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "A review convoy member blocked on an operator AskUserQuestion about review depth; review agents must decide and record, not ask.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3081",
      "rank": 247,
      "size": "S",
      "importance": "high",
      "score": 80,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "The agent git guard is PATH-based and an agent stripped it unprompted to get past a false block; a control the agent can remove isn't one.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2627",
      "rank": 248,
      "size": "S",
      "importance": "high",
      "score": 79,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "connect-integrations",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Linear poller is blind after cycle rollover",
      "rationale": "Linear poller is blind after cycle rollover — active-cycle filter returns 0 issues.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6348",
      "rank": 249,
      "size": "S",
      "importance": "medium",
      "score": 54,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [
        {
          "zone": "conversation-runtime",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "PAN-7976 (merged) allows a handoff without Git. Verify, then check if a failed handoff is still neither logged nor shown.",
      "rationale": "Rank held. The main part is covered by PAN-7976, which merged on 2026-12-29; what is left is the hidden error text.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2165",
      "rank": 250,
      "size": "XS",
      "importance": "high",
      "score": 79,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "post-merge-closeout",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "xbrief-planning",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "pan close: close-issue phase reports success but leaves issue OPEN / wrong labels (remove-label aborts on absent label; no-vBRIEF trans…",
      "rationale": "pan close close-issue phase reports success but leaves the issue OPEN / wrong labels.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2905",
      "rank": 251,
      "size": "S",
      "importance": "high",
      "score": 79,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "Dashboard steady-state CPU ~50% keeps API responses at 0.5-1.5s",
      "rationale": "Dashboard steady-state ~50% CPU keeps API responses at 0.5-1.5s — a residual burner profile and fix.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2379",
      "rank": 252,
      "size": "S",
      "importance": "high",
      "score": 79,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "swarm-strike",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "verification-gates",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "workspace-docker",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "dependency install is warn-only + 60s timeout → false verify failures against empty node_modules (blocks swarm convergence)",
      "rationale": "Verify-gate dependency install is warn-only + 60s timeout, producing false verify failures against empty node_modules.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6582",
      "rank": 253,
      "size": "L",
      "importance": "medium",
      "score": 54,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "Burn down src/dashboard/server wall-clock waits (82 files, 202 lines) to eventually()/fake timers. After PAN-6580.",
      "rationale": "Rank unchanged; its dependency PAN-6580 merged (PR #6590) on 2026-12-14, so the dependsOn link was removed. New follow-up of PAN-6580: ratchet burn-down of real-time waits in dashboard server tests. Same reasoning and tier as PAN-6583.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6583",
      "rank": 254,
      "size": "L",
      "importance": "medium",
      "score": 54,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "Burn down src/lib wall-clock waits (81 files, 209 lines) to eventually()/fake timers; lowers CI flake risk. After PAN-6580.",
      "rationale": "Rank unchanged: the issue was touched since the last pass, but its scope is the same 81 files and 209 lines. It is useful against flaky CI runs but broad, so it stays below PAN-6586 and PAN-6587.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6584",
      "rank": 255,
      "size": "L",
      "importance": "medium",
      "score": 52,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "Burn down tests/ wall-clock waits (90 files, 190 lines) to eventually()/fake timers. After PAN-6580.",
      "rationale": "Rank unchanged; its dependency PAN-6580 merged (PR #6590) on 2026-12-14, so the dependsOn link was removed. New follow-up of PAN-6580: ratchet burn-down of real-time waits under tests/. Same reasoning and tier as PAN-6583.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8452",
      "rank": 256,
      "size": "M",
      "importance": "medium",
      "score": 54,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "bots",
          "source": "ai-inferred",
          "confidence": 0.4
        },
        {
          "zone": "costs",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Record each recurring agent run with its cost and its real outcome, not only that the prompt was delivered.",
      "rationale": "New issue from the draft order book on loop costs, T3 Code and mods, which the operator releases. It comes first because every later step is judged by this record, and it is useful alone.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8453",
      "rank": 257,
      "size": "M",
      "importance": "medium",
      "score": 50,
      "condition": "ok",
      "dependsOn": [
        "PAN-8452"
      ],
      "zones": [
        {
          "zone": "costs",
          "source": "ai-inferred",
          "confidence": 0.7
        }
      ],
      "why": "Usage: show which schedules spend money on reading old history, and compare two context policies. After PAN-8452.",
      "rationale": "New issue from the draft order book on loop costs, T3 Code and mods, which the operator releases. It reads the run record of PAN-8452.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8454",
      "rank": 258,
      "size": "L",
      "importance": "medium",
      "score": 50,
      "condition": "ok",
      "dependsOn": [
        "PAN-8453"
      ],
      "zones": [
        {
          "zone": "conversation-runtime",
          "source": "ai-inferred",
          "confidence": 0.8
        }
      ],
      "why": "Keep one visible, searchable conversation while each run gets a fresh provider session. After PAN-8453.",
      "rationale": "New issue from the draft order book on loop costs, T3 Code and mods, which the operator releases. It is the base of the context policies. Its body names PAN-8453 as a prerequisite.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8455",
      "rank": 259,
      "size": "L",
      "importance": "medium",
      "score": 50,
      "condition": "ok",
      "dependsOn": [
        "PAN-8454"
      ],
      "zones": [
        {
          "zone": "conversation-runtime",
          "source": "ai-inferred",
          "confidence": 0.8
        }
      ],
      "why": "Context policies Standard, Eager, Stateless and Loop for a conversation or schedule, with notes. After PAN-8454.",
      "rationale": "New issue from the draft order book on loop costs, T3 Code and mods, which the operator releases. It gives the largest saving for recurring runs, and needs the separate sessions of PAN-8454.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8456",
      "rank": 260,
      "size": "M",
      "importance": "medium",
      "score": 46,
      "condition": "ok",
      "dependsOn": [
        "PAN-8455"
      ],
      "zones": [
        {
          "zone": "composer-chat",
          "source": "ai-inferred",
          "confidence": 0.4
        },
        {
          "zone": "conversation-list",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Show the context mode and a preview of the next run in the header, row menu and schedule editor. After PAN-8455.",
      "rationale": "New issue from the draft order book on loop costs, T3 Code and mods, which the operator releases. It makes the policies of PAN-8455 usable. A clickable mockup comes first.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8457",
      "rank": 261,
      "size": "L",
      "importance": "medium",
      "score": 50,
      "condition": "ok",
      "dependsOn": [
        "PAN-8456"
      ],
      "zones": [
        {
          "zone": "bots",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "flywheel",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Managed context: a supervisor starts with what changed since its last run, in at most 8 KiB. After PAN-8456.",
      "rationale": "New issue from the draft order book on loop costs, T3 Code and mods, which the operator releases. It saves the Flywheel and bots the turns in which they gather known state again.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8458",
      "rank": 262,
      "size": "L",
      "importance": "medium",
      "score": 52,
      "condition": "ok",
      "dependsOn": [
        "PAN-8457"
      ],
      "zones": [
        {
          "zone": "bots",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "flywheel",
          "source": "ai-inferred",
          "confidence": 0.7
        }
      ],
      "why": "Wake a supervisor only when something changed or is due; an unchanged check costs no model call. After PAN-8457.",
      "rationale": "New issue from the draft order book on loop costs, T3 Code and mods, which the operator releases. It ends paid runs in which nothing changed, and keeps a failed check apart from a quiet period.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-7973",
      "rank": 263,
      "size": "M",
      "importance": "medium",
      "score": 52,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "Lint for JavaScript catches that cannot work inside Effect generators, and finish the audit. PAN-4551 is merged.",
      "rationale": "Rank held. PAN-4551 has merged and its language service has the two rules, so nothing is left before it.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-7971",
      "rank": 264,
      "size": "M",
      "importance": "medium",
      "score": 50,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "Ten nested Effect runs lose the cancellation and context of their parent. PAN-4551 is merged: can start.",
      "rationale": "Rank held. PAN-4551 has merged, so nothing is left before it. No user has seen a fault from it.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8097",
      "rank": 265,
      "size": "S",
      "importance": "medium",
      "score": 46,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "acp-harness",
          "source": "ai-inferred",
          "confidence": 0.9
        }
      ],
      "why": "ACP: a frame over 16 MiB or with invalid UTF-8 ends the session without a clear reason. PAN-4551 is merged.",
      "rationale": "Rank held. The limit came with Effect 4.2.2, which has merged, so nothing is left before it. No case has been measured.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4302",
      "rank": 266,
      "size": "M",
      "importance": "high",
      "score": 72,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "github-api",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "~19 files exec gh directly, bypassing runGh: spend is unattributed and keeps hitting GitHub during quota pause. Follow-up to PAN-4291",
      "rationale": "New follow-up split out of PAN-4291 (in pipeline at rank 2): it migrates the remaining direct gh callers to runGh so the quota ledger attributes spend and non-essential callers respect quota pauses. The file list and grep-based ACs are concrete, so condition is ok; it ranks just after PAN-2259 (GraphQL quota burn) because it completes the same quota-hardening line and needs PAN-4291 to land first.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2080",
      "rank": 267,
      "size": "M",
      "importance": "high",
      "score": 78,
      "condition": "needs-refinement",
      "dependsOn": [
        "PAN-2079"
      ],
      "zones": [
        {
          "zone": "tts-voice",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "External transports (email/Slack/push/TTS) still plausible; its stated dependency on the PAN-2079 Inbox spine is undercut by boot…",
      "rationale": "Triage: the idea survives but its dependency on the PAN-2079 spine (built atop boot reconciliation) is substantially undercut. Parent epic PAN-2075 is closed, so the contains edge is dropped. Rank held.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6588",
      "rank": 268,
      "size": "M",
      "importance": "medium",
      "score": 52,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "ci-workflows",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Triage tests the CI headroom reporter flags at ratio >=0.40; waits for PAN-6580 merge plus ten main CI runs of data.",
      "rationale": "Rank unchanged; its dependency PAN-6580 merged (PR #6590) on 2026-12-14, so the dependsOn link was removed. New follow-up of PAN-6580. Time-gated: it needs ten main CI runs of headroom-reporter output after PAN-6580 merges, so it ranks below the conversion clusters.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1436",
      "rank": 269,
      "size": "S",
      "importance": "high",
      "score": 78,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "agent-liveness",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "PAN-1419 follow-up: stale stopped-agent zombies still pollute dashboard list",
      "rationale": "Stale stopped-agent zombies pollute the dashboard list — must be excluded from reconciliation resume candidates.",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-3535",
      "rank": 270,
      "size": "S",
      "importance": "high",
      "score": 78,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "reload-deploy",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "The drain/resume hold is re-derived from the caller's env each boot, so any restart from a clean shell silently drops it.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6589",
      "rank": 271,
      "size": "S",
      "importance": "medium",
      "score": 48,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "ci-workflows",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Decide CI shard maxWorkers and tmpfs temp dirs from PSI data; waits for PAN-6580 merge plus ten main CI runs.",
      "rationale": "Rank unchanged; its dependency PAN-6580 merged (PR #6590) on 2026-12-14, so the dependsOn link was removed. New follow-up of PAN-6580. Time-gated on ten main runs of PSI data and may close with no change, so it ranks at the end of this cluster.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6585",
      "rank": 272,
      "size": "M",
      "importance": "medium",
      "score": 46,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "Replace wall-clock budgets in 4 browser e2e/playwright specs (60 lines) or mark them wall-clock-ok. After PAN-6580.",
      "rationale": "Rank unchanged; its dependency PAN-6580 merged (PR #6590) on 2026-12-14, so the dependsOn link was removed. New follow-up of PAN-6580 for browser-driven specs, which may keep Playwright-native waits; smaller and less flake-prone than the unit clusters, so slightly lower.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3325",
      "rank": 273,
      "size": "S",
      "importance": "high",
      "score": 78,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "workspace-docker",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "A fresh workspace ships an empty-but-present node_modules, so tooling silently resolves the parent repo's deps and gates go false-green.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3270",
      "rank": 274,
      "size": "S",
      "importance": "high",
      "score": 78,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "workspace-docker",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "New workspaces arrive with empty node_modules and bun off the agent shell PATH, so the documented bun install remedy fails.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4487",
      "rank": 275,
      "size": "XS",
      "importance": "high",
      "score": 74,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "swarm-strike",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "cleanAgentState whitelist drops foreman, modelSpawnKey, workspaceId on every state.json write; add fields + round-trip test",
      "rationale": "New issue with a precise root cause and a one-line fix plus a named test. The whitelist silently discards three AgentState fields, so the MODEL inspector always shows a fallback spawn key and foreman ownership is lost on the first save. It touches the same whitelist PAN-4253 extends, so landing it first avoids a conflict and gives that slice a tested pattern.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3257",
      "rank": 276,
      "size": "S",
      "importance": "high",
      "score": 78,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "terminal-delivery",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Crash-resume leaves a stale PTY socket and drops supervisorEnabled from state.json, so every supervisor delivery fails afterwards.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3129",
      "rank": 277,
      "size": "M",
      "importance": "high",
      "score": 78,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "No symlink/TOCTOU containment on canonical writes under agent-controlled paths; a planted symlink redirects a server-side write.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4349",
      "rank": 278,
      "size": "S",
      "importance": "high",
      "score": 72,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "github-api",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Agent-side GitHub reads prefer REST over GraphQL gh --json until PAN-4302 meters callers; protects the hourly quota",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3062",
      "rank": 279,
      "size": "M",
      "importance": "high",
      "score": 78,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "The shared primary main worktree stacks several sessions' commits, so whoever pushes next ships everyone else's unverified work.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3048",
      "rank": 280,
      "size": "XS",
      "importance": "high",
      "score": 78,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [],
      "why": "Pipeline auto-commit lands Overdeck's own .pan/drafts PRD into product feature branches; the exclusion list is duplicated and has drifted.",
      "rationale": "Triage: the old auto-committer is gone; verify .pan/drafts exclusion drift against whatever now commits .pan/ artifacts to feature branches (see PAN-3935 for the post-cut promotion bug). Rank held.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3032",
      "rank": 281,
      "size": "S",
      "importance": "high",
      "score": 78,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "reload-deploy",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "workspace-docker",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Rebuild composes under overdeck-feature- while Traefik labels name myn-feature- devnet, and traefik attaches are runtime-only.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3902",
      "rank": 282,
      "size": "S",
      "importance": "high",
      "score": 74,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "reload-deploy",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "verification-gates",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Verification gates inherit OVERDECK_* env from the dashboard, so host boot state (e.g. OVERDECK_NO_RESUME) can red any branch",
      "rationale": "Gate subprocesses must run with a scrubbed OVERDECK_* env; otherwise host state produces non-reproducible reds that look like flakes.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4629",
      "rank": 283,
      "size": "M",
      "importance": "high",
      "score": 72,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "github-api",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "setup-onboarding",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Fresh npx machine cannot pan start: no gh auth token fallback for the GitHub tracker, and registration derives the wrong issue prefix.",
      "rationale": "New issue: on a fresh npx install with gh logged in, pan start fails with Tracker not configured, and project registration picked OVERDECK instead of PAN. Both block first-run onboarding outright; causes are verified and the acceptance tests are concrete.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4577",
      "rank": 284,
      "size": "M",
      "importance": "high",
      "score": 70,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "memory",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Operator's facts didn't follow them to a new Mac: no importer for Claude auto-memory. PAN-3957 merged, so W9-W11 are unblocked.",
      "rationale": "A 2026-10-25 field report shows the operator's Claude auto-memory facts stayed on the original machine when they set up a new Mac with npx, because this importer does not exist yet. That is live operator pain on the multi-machine onboarding path, next to PAN-4629 and PAN-4628, so it moves from 668 to 172 and from medium to high. Its blocker PAN-3957 closed as completed, so the work is unblocked.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8114",
      "rank": 285,
      "size": "S",
      "importance": "medium",
      "score": 62,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "memory",
          "source": "ai-inferred",
          "confidence": 0.8
        }
      ],
      "why": "Memory recovery at start looks at the same 100 oldest transcripts each time; all are missing, 2,397 others wait.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8122",
      "rank": 286,
      "size": "S",
      "importance": "medium",
      "score": 60,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "memory",
          "source": "ai-inferred",
          "confidence": 0.8
        }
      ],
      "why": "Pi and Codex memory readers stop for good at 1 MiB of records without text.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8128",
      "rank": 287,
      "size": "S",
      "importance": "medium",
      "score": 60,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "memory",
          "source": "ai-inferred",
          "confidence": 0.8
        }
      ],
      "why": "Pi and Codex get only three memory extractions per session, because the counter is reset by a Claude hook only.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8121",
      "rank": 288,
      "size": "S",
      "importance": "medium",
      "score": 58,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "memory",
          "source": "ai-inferred",
          "confidence": 0.8
        }
      ],
      "why": "A registry refresh makes the memory poller skip new transcript lines.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8120",
      "rank": 289,
      "size": "S",
      "importance": "medium",
      "score": 58,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "memory",
          "source": "ai-inferred",
          "confidence": 0.8
        }
      ],
      "why": "Memory recovery reads Codex files as Pi and writes the wrong role and issue.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8137",
      "rank": 290,
      "size": "S",
      "importance": "medium",
      "score": 58,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "memory",
          "source": "ai-inferred",
          "confidence": 0.8
        }
      ],
      "why": "Memory of review sessions is stored as a conversation without its issue. Related to the folder names of PAN-8112.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8136",
      "rank": 291,
      "size": "S",
      "importance": "medium",
      "score": 60,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "agent-hooks",
          "source": "ai-inferred",
          "confidence": 0.3
        },
        {
          "zone": "memory",
          "source": "ai-inferred",
          "confidence": 0.6
        }
      ],
      "why": "Task notices are ranked like questions: 1,153 of 2,734 memory answers went to them.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8110",
      "rank": 292,
      "size": "M",
      "importance": "medium",
      "score": 58,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "Owner asked: does memory as a whole do its job? A conversation reviews it; 24 defects are filed, the main answer is open.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8124",
      "rank": 293,
      "size": "S",
      "importance": "medium",
      "score": 58,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "mcp-surface",
          "source": "ai-inferred",
          "confidence": 0.6
        },
        {
          "zone": "memory",
          "source": "ai-inferred",
          "confidence": 0.4
        }
      ],
      "why": "MCP memory_search promises results of your project but searches all projects when the folder is not registered.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8127",
      "rank": 294,
      "size": "S",
      "importance": "medium",
      "score": 54,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "memory",
          "source": "ai-inferred",
          "confidence": 0.6
        }
      ],
      "why": "Memory search with a tag finds nothing at limit 1, because tags are checked after the list is cut.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3307",
      "rank": 295,
      "size": "XS",
      "importance": "high",
      "score": 62,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "commitlint scope-enum lists 11 scopes, 14 real ones are missing, and it still names the removed beads scope — trains everyone to ignore it.",
      "rationale": "Re-ranked up. It carries the substrate-improvement label, which the ranking rules floor at high importance regardless of how small the change reads. The substance is modest — a stale commitlint scope-enum — but it warns on the majority of legitimate commits and trains every agent to ignore commitlint output, which quietly disarms a gate.",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-2642",
      "rank": 296,
      "size": "XL",
      "importance": "high",
      "score": 77,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "Cost strategy: waste detection over budget policing",
      "rationale": "Epic — cost strategy: retire invented limits, land the progress-aware breaker, make dollars honest. Ranked by aggregate child impact; the breaker is the one real guard.",
      "gate": "blocked",
      "planning": "skip",
      "isEpic": true
    },
    {
      "issue": "PAN-1868",
      "rank": 297,
      "size": "XS",
      "importance": "high",
      "score": 77,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "costs",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Cost-bleed circuit breaker: progress-aware, always-on guard against runaway agent spend",
      "rationale": "Cost-bleed circuit breaker — progress-aware, always-on guard against runaway spend; the one real guard the epic authorizes. Updated since the prior run (comment/label activity); body substance unchanged, rank held. Note: its costBleedMonitor is described as a deacon patrol — deacon-lite is the new home. Blocker PAN-2466 closed since the prior run; dependsOn pruned.",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-4847",
      "rank": 298,
      "size": "S",
      "importance": "high",
      "score": 76,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "review-pipeline",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Remote reap silently skips review request when a background writer dirties a tracked file; pipeline stalls at PR-open.",
      "rationale": "New issue placed in the open rank-177 slot: a silent pipeline stall (review never requested after Fly reap) that also blocks PAN-4696 FR-2; root cause is an unidentified background writer of .overdeck/context/codebase/concerns.md plus an over-strict porcelain dirty check in requestReviewThroughRoute.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1042",
      "rank": 299,
      "size": "S",
      "importance": "high",
      "score": 77,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "costs",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "cost_events retention: 14 months of granular rows accumulating with ad-hoc partial deletions",
      "rationale": "cost_events retention — 14 months of granular rows accumulating with no policy; DB bloat.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4844",
      "rank": 300,
      "size": "S",
      "importance": "medium",
      "score": 58,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "costs",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Claude Code parser prices glm-*/qwen3* as Sonnet 4, ohmypi prices DashScope at $0; route both to custom rows.",
      "rationale": "New cost bug found while planning PAN-4827: two parsers mis-route GLM and Qwen models, so cost reports are wrong for those sessions. It is small, self-contained and independent, so it takes the free rank 179 near PAN-4827.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3775",
      "rank": 301,
      "size": "S",
      "importance": "high",
      "score": 76,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "makeDbLive opens overdeck.db unmigrated; zero-table db poisons a vitest worker home and breaks later read-only audits.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3652",
      "rank": 302,
      "size": "XS",
      "importance": "high",
      "score": 76,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "ci-workflows",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "No workflow_dispatch on ci.yml / state-plane-branches.yml, so an unverified main tip can never be verified and DoD row 6 blocks close-out.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3463",
      "rank": 303,
      "size": "S",
      "importance": "high",
      "score": 76,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "agent-liveness",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "swarm-strike",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "A legitimate empty-diff slot outcome can never pass item verify, so the slot wedges and blocks dispatch of remaining items forever.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3460",
      "rank": 304,
      "size": "S",
      "importance": "high",
      "score": 76,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "swarm-strike",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "verification-gates",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Per-item verify_commands that run the whole root suite make slot merge gates load-fragile and hold a patrol in flight for ~17 minutes.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3454",
      "rank": 305,
      "size": "M",
      "importance": "high",
      "score": 76,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "agent-hooks",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "costs",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "review-pipeline",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Cost hook rescans fork-copied parent history from byte 0 under the reviewer's id — fabricated cache-miss warnings and double-billed spend.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3306",
      "rank": 306,
      "size": "S",
      "importance": "high",
      "score": 76,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "swarm-strike",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Three layers disagree on how a strike rebases: the prompt instructs it, the launcher guard blocks it, sync-main resolves the wrong worktree.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3297",
      "rank": 307,
      "size": "S",
      "importance": "high",
      "score": 76,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "agent-liveness",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "reload-deploy",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "terminal-delivery",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "After a dashboard restart, delivery calls a healthy agent a zombie while resume calls it healthy; both classifiers can't be right.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3274",
      "rank": 308,
      "size": "S",
      "importance": "high",
      "score": 76,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [
        {
          "zone": "agent-liveness",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "review-pipeline",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "A test-role agent spawned and never ran a turn, holding an approved CI-green issue out of the merge gate behind a stale failed verdict.",
      "rationale": "Triage: a never-run test-role agent stranding its issue may still occur; verify against current test-dispatch/merge-gate. Rank held.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5488",
      "rank": 309,
      "size": "S",
      "importance": "high",
      "score": 72,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "xbrief-planning",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Plan dialog header Stop completes planning while footer Stop aborts to Todo; same label, opposite outcomes.",
      "rationale": "New UX bug where a user who means to cancel accepts an unfinalized plan instead; placed in the high band with small, well-located fixes.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5544",
      "rank": 310,
      "size": "S",
      "importance": "high",
      "score": 68,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "flywheel",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Flywheel author/assignee rail hardcodes login eltmon in skill, role and vision; non-maintainer installs skip or ungate issues.",
      "rationale": "New issue. The Flywheel's default-deny security rail only holds for the maintainer, so every other operator's loop either skips their own issues or acts ungated; the fix (render the operator's forge login at sync or read it from flywheel status) is small and well-scoped, so it ranks with the other Flywheel correctness work near PAN-4365.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5548",
      "rank": 311,
      "size": "XS",
      "importance": "high",
      "score": 66,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "flywheel",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "CodeRabbit follow-up issues hard-code assignee eltmon; other operators' Flywheel gate never passes them. Sibling of PAN-5544.",
      "rationale": "New: same hard-coded-operator defect as PAN-5544 (rank 200) in advisory-followup.ts; small fix that makes CodeRabbit follow-ups work for non-maintainer installs, so it sits right after its sibling.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4342",
      "rank": 312,
      "size": "M",
      "importance": "medium",
      "score": 64,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "deft-sageox",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "lanes",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "review-pipeline",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Re-review rounds resume every lane on its own round-1 findings; give each round one fresh critic lane (Deft method)",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3174",
      "rank": 313,
      "size": "S",
      "importance": "high",
      "score": 76,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "spanning-members",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "workspace-docker",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Polyrepo UAT stacks 504: Traefik labels carry the old myn- prefix, Traefik isn't on the overdeck-* devnet, and the fe port is wrong.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5674",
      "rank": 314,
      "size": "S",
      "importance": "medium",
      "score": 58,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "composer-chat",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Chat renderer skips inlineCode, so backtick file paths never become chips; link inline code whose whole text is an existing path.",
      "rationale": "Self-contained chat usability fix with a clear cause (ChatMarkdown TEXT_LINK_SKIP_NODE_TYPES) and testable criteria.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-7470",
      "rank": 315,
      "size": "XS",
      "importance": "medium",
      "score": 56,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "memory",
          "source": "ai-inferred",
          "confidence": 0.3
        }
      ],
      "why": "A broken budget-state.json turned docs excerpts off on one machine since July, without a word. Write by rename; read a broken file as empty.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6268",
      "rank": 316,
      "size": "M",
      "importance": "medium",
      "score": 54,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "10 Major CodeRabbit findings on merged PAN-6041 P5 annotations: notes lost on Stop/Resume or scheduled sends, Send hijacks Enter.",
      "rationale": "New auto-filed CodeRabbit follow-up on the just-merged browser P5 delivery; all ten are Major frontend data-loss and key-handling findings, so it sits at the top of the medium follow-up band.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6547",
      "rank": 317,
      "size": "M",
      "importance": "medium",
      "score": 54,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "anywhere-account",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "15 CodeRabbit findings (6 Major) on merged PAN-6149 Linear replies: questions lost on failed delivery, wrong model, relay settlement.",
      "rationale": "New CodeRabbit follow-up on the merged Linear agent replies work (PAN-6149); ranked with other medium follow-ups because six Major findings can drop answers or misreport delivery, but the feature is not substrate.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-7692",
      "rank": 318,
      "size": "S",
      "importance": "medium",
      "score": 54,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "bots",
          "source": "ai-inferred",
          "confidence": 0.8
        },
        {
          "zone": "connect-integrations",
          "source": "ai-inferred",
          "confidence": 0.8
        }
      ],
      "why": "6 CodeRabbit findings on merged PAN-6601 PR #7688; 3 Major: finished answers lost to a timeout, old end states taken as new.",
      "rationale": "New follow-up. The three Major findings affect the answers posted to Slack, so they should be settled before the Slack app is public.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-7994",
      "rank": 319,
      "size": "S",
      "importance": "medium",
      "score": 54,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "memory",
          "source": "ai-inferred",
          "confidence": 0.8
        }
      ],
      "why": "7 CodeRabbit findings on merged PAN-7923 PR #7992; 2 Major: secrets in a cited address can be stored or shown in an error.",
      "rationale": "New issue, placed with the follow-ups that hold Major findings. Memory facts are committed to the repository, so a stored secret would be published.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-7764",
      "rank": 320,
      "size": "S",
      "importance": "medium",
      "score": 54,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "backlog-sequencer",
          "source": "ai-inferred",
          "confidence": 0.7
        },
        {
          "zone": "github-api",
          "source": "ai-inferred",
          "confidence": 0.6
        },
        {
          "zone": "project-refresh",
          "source": "ai-inferred",
          "confidence": 0.8
        }
      ],
      "why": "5 CodeRabbit findings on merged PAN-7682 PR #7757; 2 Major: stale issue views after a read, a partial ticket read holds for 4 hours.",
      "rationale": "New follow-up with two Major findings, so it ranks just ahead of the follow-ups with one. Both can show or rank an incomplete ticket list as if it were complete.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-7732",
      "rank": 321,
      "size": "M",
      "importance": "medium",
      "score": 52,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "flywheel",
          "source": "ai-inferred",
          "confidence": 0.8
        },
        {
          "zone": "needs-you",
          "source": "ai-inferred",
          "confidence": 0.8
        }
      ],
      "why": "12 CodeRabbit findings on merged PAN-7710 PR #7723; 1 Major: turn-end state is not restored in the runtime mirror.",
      "rationale": "New follow-up. One Major finding can hide a Flywheel request after a restart; the others are Minor.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-7901",
      "rank": 322,
      "size": "S",
      "importance": "medium",
      "score": 52,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "xbrief-planning",
          "source": "ai-inferred",
          "confidence": 0.8
        }
      ],
      "why": "7 CodeRabbit findings on merged PAN-7863 PR #7893; 1 Major: behaviors are lost when critic IDs collide.",
      "rationale": "New issue, placed beside the other CodeRabbit follow-ups that hold a Major finding.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-7854",
      "rank": 323,
      "size": "M",
      "importance": "medium",
      "score": 52,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "skills",
          "source": "ai-inferred",
          "confidence": 0.9
        }
      ],
      "why": "9 CodeRabbit findings on merged PAN-7837 PR #7849; 2 Major: wrong workspace folder for an issue, wrong skill snapshot loaded.",
      "rationale": "New issue, placed beside the other CodeRabbit follow-ups that hold Major findings; both Major ones can load the wrong skills for an agent.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-7752",
      "rank": 324,
      "size": "S",
      "importance": "medium",
      "score": 52,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "github-api",
          "source": "ai-inferred",
          "confidence": 0.7
        },
        {
          "zone": "needs-you",
          "source": "ai-inferred",
          "confidence": 0.8
        }
      ],
      "why": "5 CodeRabbit findings on merged PAN-7746 PR #7750; 1 Major: damaged Git metadata is taken as \"no remote\", which hides a fault.",
      "rationale": "New follow-up. The Major finding can hide a project that needs help, so it ranks with the other follow-ups that have one Major finding.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6184",
      "rank": 325,
      "size": "M",
      "importance": "medium",
      "score": 52,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "10 minor CodeRabbit findings on merged PAN-6174 PR #6183; failed bulk pane read reports live agents exited, git errors fail agent list.",
      "rationale": "New CodeRabbit follow-up to the merged spawn-storm fix; two findings can misreport live agents or fail the agents listing, so it sits beside PAN-6175 at rank 205.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6355",
      "rank": 326,
      "size": "S",
      "importance": "medium",
      "score": 52,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "agent-liveness",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "anywhere-account",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "4 minor CodeRabbit findings on the account-switch banner: a failed liveness or sign-in read can clear failures or drop queued moves.",
      "rationale": "PAN-6352 merged and closed, so its dependency is gone; rank held at 205 at the top of the fresh medium CodeRabbit follow-ups, since a failed scan read as empty can still clear the banner.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6411",
      "rank": 327,
      "size": "M",
      "importance": "medium",
      "score": 52,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "skills",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "17 CodeRabbit findings (6 Major) on merged PAN-6390 wiki skill: secret redaction gaps across chunks and raw/ copies, scaffold overwrite.",
      "rationale": "New follow-up filed after PAN-6390 merged; the Major redaction findings matter before PAN-6400 ingests more sources, so it joins the mid-tier follow-up band.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-7168",
      "rank": 328,
      "size": "S",
      "importance": "medium",
      "score": 52,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "conversation-runtime",
          "source": "ai-inferred",
          "confidence": 0.8
        }
      ],
      "why": "5 CodeRabbit findings on merged PAN-7155; 2 Major: reader cache budget misses unmatched bodies, empty window has no paging cursor.",
      "rationale": "New this pass: ranked beside the other CodeRabbit follow-ups that carry two Major findings. The parent has merged, so nothing holds it back, but it edits the transcript reader that PAN-7161 also changes.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6641",
      "rank": 329,
      "size": "S",
      "importance": "medium",
      "score": 52,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "conversation-runtime",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Memory compression, session metadata and enrichment readers still count api-request-blob copies of past turns; skip them.",
      "rationale": "New issue found while planning PAN-6640; a contained multi-reader filter fix with named files and tests, ranked with comparable medium S correctness work after PAN-6640 lands the pattern.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8117",
      "rank": 330,
      "size": "S",
      "importance": "medium",
      "score": 50,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "memory",
          "source": "ai-inferred",
          "confidence": 0.8
        }
      ],
      "why": "Memory health counts one extraction twice and can hide a failed rollup.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8126",
      "rank": 331,
      "size": "XS",
      "importance": "medium",
      "score": 50,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "memory",
          "source": "ai-inferred",
          "confidence": 0.6
        }
      ],
      "why": "Memory doctor calls a workspace healthy that was never measured.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8125",
      "rank": 332,
      "size": "XS",
      "importance": "medium",
      "score": 50,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "memory",
          "source": "ai-inferred",
          "confidence": 0.6
        }
      ],
      "why": "Memory doctor fails a project because an agent of another project runs.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8139",
      "rank": 333,
      "size": "S",
      "importance": "medium",
      "score": 48,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "memory",
          "source": "ai-inferred",
          "confidence": 0.8
        }
      ],
      "why": "Memory records lose the Git branch, although the transcript has it.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8142",
      "rank": 334,
      "size": "S",
      "importance": "medium",
      "score": 48,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "memory",
          "source": "ai-inferred",
          "confidence": 0.6
        }
      ],
      "why": "Prompt ranking drops two-letter words, so a memory fact with the ID or tag PR or CI is never found by it.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8524",
      "rank": 335,
      "size": "S",
      "importance": "medium",
      "score": 50,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "local-models",
          "source": "ai-inferred",
          "confidence": 0.7
        },
        {
          "zone": "mcp-surface",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "10 Minor CodeRabbit findings on merged PAN-8471 PR #8512: turning Public MCP off can end with it still on; Funnel rollback.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6175",
      "rank": 336,
      "size": "S",
      "importance": "medium",
      "score": 50,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "9 CodeRabbit findings on merged PAN-6151 PR #6167; 1 Major: a failed checkpoint batch diff makes every retained turn look unchanged.",
      "rationale": "New auto-filed CodeRabbit follow-up; placed with other medium follow-ups since one Major checkpoint finding is real but the rest are minor/docs.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-7888",
      "rank": 337,
      "size": "S",
      "importance": "medium",
      "score": 50,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "review-pipeline",
          "source": "ai-inferred",
          "confidence": 0.8
        }
      ],
      "why": "4 CodeRabbit findings on merged PAN-7867 PR #7883; 1 Major: metadata collection before the route record has no limit.",
      "rationale": "New issue, placed beside the other CodeRabbit follow-ups that hold a Major finding.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6234",
      "rank": 338,
      "size": "S",
      "importance": "medium",
      "score": 48,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "CodeRabbit follow-up for merged PAN-6219 (PR #6229): 5 Minor findings in the browser dashboard hand-off; fix or close each.",
      "rationale": "New advisory CodeRabbit follow-up with five Minor findings; placed in the medium band with the other recent CodeRabbit follow-ups.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-7908",
      "rank": 339,
      "size": "S",
      "importance": "medium",
      "score": 46,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "costs",
          "source": "ai-inferred",
          "confidence": 0.8
        }
      ],
      "why": "6 Minor CodeRabbit findings on merged PAN-7899 PR #7906: cost backfill counts, unpriced events, a missing --write in the text.",
      "rationale": "New issue, placed beside the other CodeRabbit follow-ups with only Minor findings.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8470",
      "rank": 340,
      "size": "S",
      "importance": "medium",
      "score": 46,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "bots",
          "source": "ai-inferred",
          "confidence": 0.7
        },
        {
          "zone": "conversation-runtime",
          "source": "ai-inferred",
          "confidence": 0.4
        }
      ],
      "why": "7 Minor CodeRabbit findings on merged PAN-8422 PR #8449: a deleted bot chat can be resumed or written again by a race.",
      "rationale": "New follow-up, placed with the other Minor-only follow-ups. Check the three races around deletion first, because they can bring back data that a person deleted.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-7756",
      "rank": 341,
      "size": "S",
      "importance": "medium",
      "score": 46,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "github-api",
          "source": "ai-inferred",
          "confidence": 0.8
        }
      ],
      "why": "5 Minor CodeRabbit findings on merged PAN-7749 PR #7754: head compare and ticket lookup, a late read can overwrite a newer row.",
      "rationale": "New follow-up with Minor findings only, so it ranks beside the other follow-ups of that kind. The late read that overwrites a merged row is the one to settle first.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8500",
      "rank": 342,
      "size": "S",
      "importance": "medium",
      "score": 46,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "bots",
          "source": "ai-inferred",
          "confidence": 0.3
        },
        {
          "zone": "connect-integrations",
          "source": "ai-inferred",
          "confidence": 0.7
        }
      ],
      "why": "3 Minor CodeRabbit findings on merged PAN-8485 PR #8492: start signs can be lost or stay after a failed launch; one weak test.",
      "rationale": "New issue, placed with the other follow-ups that have only Minor findings. The worst case is a wrong or missing reaction on a chat message.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8559",
      "rank": 343,
      "size": "XS",
      "importance": "medium",
      "score": 46,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "e2e-specs",
          "source": "ai-inferred",
          "confidence": 0.3
        },
        {
          "zone": "terminal-delivery",
          "source": "ai-inferred",
          "confidence": 0.4
        }
      ],
      "why": "2 Minor CodeRabbit findings on merged PAN-8540 PR #8553: a late turn start can replace a newer stop; a test hides its log.",
      "rationale": "New issue, placed with the other tickets that hold only Minor findings. The late turn start could show a finished agent as working.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6274",
      "rank": 344,
      "size": "M",
      "importance": "medium",
      "score": 48,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "skills",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "18 Minor CodeRabbit findings on merged PAN-6239 Skills panel (PR #6273): issue-scope writes, ownership check, stale skill state.",
      "rationale": "New auto-filed CodeRabbit follow-up on the just-merged Skills button work; all findings are Minor, but several are real scope and stale-state bugs, so it joins the medium follow-up band at rank 205.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6089",
      "rank": 345,
      "size": "S",
      "importance": "medium",
      "score": 46,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [
        {
          "zone": "workspace-docker",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "4 minor CodeRabbit findings on merged PR #6085; items 1 and 2 overlap PAN-6088 (slot reset race, Docker-read docs). Dedupe first.",
      "rationale": "New CodeRabbit relay on the PAN-6066 PR: four minor findings, two of which duplicate PAN-6088 items, so it needs deduping against PAN-6088 before pickup.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6277",
      "rank": 346,
      "size": "S",
      "importance": "medium",
      "score": 46,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "browser-host",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "stage-dock",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "10 Minor CodeRabbit findings on merged PAN-6049 DevTools dock (PR #6275): Design Mode key capture, stale caches, Inspect expiry.",
      "rationale": "New auto-filed CodeRabbit follow-up on the just-merged browser P13 DevTools work; all ten findings are Minor, so it joins the medium follow-up band at rank 205.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4365",
      "rank": 347,
      "size": "S",
      "importance": "medium",
      "score": 64,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "flywheel",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "model-catalog",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Stale defaults: workhorses.expensive is Opus 4.8 and the flywheel role is a literal that ignores the slot; evals now unblocked",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5922",
      "rank": 348,
      "size": "M",
      "importance": "medium",
      "score": 60,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "resources-page",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Disk vital and Needs-you alert share 85%/95% thresholds and the Disk breakdown as one measurer; alert missed a 98%-full disk.",
      "rationale": "Both blockers (PAN-5839 disk vitals, PAN-5846 disk breakdown) merged 2026-12-03, so this alert fix for a missed 98%-full disk is now startable.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5897",
      "rank": 349,
      "size": "M",
      "importance": "medium",
      "score": 58,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "resources-page",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Resources Capacity strip: five tiles, 'unavailable' not 0, spawn gate 'N more agents'; fixes gate never showing SOFT/BLOCKED.",
      "rationale": "Its only blocker PAN-5839 merged 2026-12-03; it also fixes the spawn gate never showing SOFT/BLOCKED, so it moves up.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6180",
      "rank": 350,
      "size": "S",
      "importance": "medium",
      "score": 48,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "composer-chat",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "workspace-docker",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "3 CodeRabbit findings on merged PAN-6168 PR #6179; 1 Major: Home composer card can misplace slash and mention menus.",
      "rationale": "New auto-filed CodeRabbit follow-up; placed in an unused rank beside comparable medium follow-ups since the Major menu-placement finding is a real UI bug and the two Minors are layout overflow.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6376",
      "rank": 351,
      "size": "S",
      "importance": "medium",
      "score": 48,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "bots",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Bots page and Connect a bot show 'Grok through the xAI API' as a run-now option; both blockers (PAN-6367, PAN-6365) merged.",
      "rationale": "Rank raised from 217 to 210 because its last blocker, PAN-6365, merged in PR #6378, so it is now startable.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8298",
      "rank": 352,
      "size": "M",
      "importance": "medium",
      "score": 48,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "agent-isolation",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "bots",
          "source": "ai-inferred",
          "confidence": 0.7
        }
      ],
      "why": "Managed bots answer in a chat only with Claude Code. Prove the limits for Codex and pi; first say so in the bot form.",
      "rationale": "New issue, placed beside the other follow-ups for bots. PAN-8188 has merged, so it can start. The small part, a form that does not offer a harness that cannot answer, can come first.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3508",
      "rank": 353,
      "size": "S",
      "importance": "high",
      "score": 74,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "reload-deploy",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "pan reload deletes the generation the global pan link points at, so the CLI vanishes mid-deploy for anyone invoking from elsewhere.",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-3303",
      "rank": 354,
      "size": "S",
      "importance": "high",
      "score": 74,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "project-home",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "An empty registered-projects 200 is treated as authoritative, latching Command Deck at 'Unknown project' until a manual page reload.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4364",
      "rank": 355,
      "size": "S",
      "importance": "medium",
      "score": 62,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "model-catalog",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "GPT-6 catalog: gpt-6-sol misclassed frontier and OpenAI tierModels still remap to GPT-5.6; prerequisites have closed",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3196",
      "rank": 356,
      "size": "S",
      "importance": "high",
      "score": 74,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "post-merge-closeout",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "workspace-docker",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Root-owned container residue makes close-out die on EACCES after passing every DoD row; same family as PAN-3570.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3186",
      "rank": 357,
      "size": "XS",
      "importance": "high",
      "score": 74,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "pipeline-state",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "One configured non-git member (auricle/infra) blanks pipeline membership for the whole project the resolver claims it can answer.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6377",
      "rank": 358,
      "size": "S",
      "importance": "medium",
      "score": 44,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "bots",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Live bot-task checks (scheduled runs, large file fetch, Grok Bot posts a video) on the operator's screen; PAN-6366 merged.",
      "rationale": "Rank unchanged: blocker PAN-6366 closed as completed, so the checks can run now, but the lead conversation runs them on the operator's screen, not the Flywheel.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8459",
      "rank": 359,
      "size": "M",
      "importance": "medium",
      "score": 44,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "mcp-surface",
          "source": "ai-inferred",
          "confidence": 0.7
        }
      ],
      "why": "Connect T3 Code to Overdeck through scoped MCP tools, read-only at first, and prove it on a pinned T3 version.",
      "rationale": "New issue from the draft order book on loop costs, T3 Code and mods, which the operator releases. It has no prerequisite, but serves people outside Overdeck, so it ranks below the cost part.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8460",
      "rank": 360,
      "size": "L",
      "importance": "medium",
      "score": 42,
      "condition": "ok",
      "dependsOn": [
        "PAN-8457",
        "PAN-8459"
      ],
      "zones": [
        {
          "zone": "mcp-surface",
          "source": "ai-inferred",
          "confidence": 0.4
        }
      ],
      "why": "A T3 Code mod: turn a request in a thread into tracked work and follow it there. After PAN-8459 and PAN-8457.",
      "rationale": "New issue from the draft order book on loop costs, T3 Code and mods, which the operator releases. It builds on the connection of PAN-8459 and the context of PAN-8457.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8461",
      "rank": 361,
      "size": "L",
      "importance": "medium",
      "score": 42,
      "condition": "ok",
      "dependsOn": [
        "PAN-8456"
      ],
      "zones": [
        {
          "zone": "mcp-surface",
          "source": "ai-inferred",
          "confidence": 0.4
        }
      ],
      "why": "A versioned, declarative extension system for mods with explicit grants and no foreign code. After PAN-8456.",
      "rationale": "New issue from the draft order book on loop costs, T3 Code and mods, which the operator releases. It is the base of the mods part, and sets the permission rules for all of it.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8462",
      "rank": 362,
      "size": "L",
      "importance": "low",
      "score": 38,
      "condition": "ok",
      "dependsOn": [
        "PAN-8461"
      ],
      "zones": [
        {
          "zone": "skills",
          "source": "ai-inferred",
          "confidence": 0.3
        }
      ],
      "why": "A Mods catalog in Settings with permission review, updates and rollback. After PAN-8461.",
      "rationale": "New issue from the draft order book on loop costs, T3 Code and mods, which the operator releases. It is of use only after the extension system of PAN-8461.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8463",
      "rank": 363,
      "size": "M",
      "importance": "low",
      "score": 34,
      "condition": "ok",
      "dependsOn": [
        "PAN-8462"
      ],
      "zones": [],
      "why": "Paste an Agent-Native mod link and read what fits Overdeck and what is missing, without running code. After PAN-8462.",
      "rationale": "New issue from the draft order book on loop costs, T3 Code and mods, which the operator releases. It explains only; the adaption itself is PAN-8464.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8464",
      "rank": 364,
      "size": "XL",
      "importance": "low",
      "score": 34,
      "condition": "ok",
      "dependsOn": [
        "PAN-8458",
        "PAN-8460",
        "PAN-8463"
      ],
      "zones": [
        {
          "zone": "agent-isolation",
          "source": "ai-inferred",
          "confidence": 0.3
        }
      ],
      "why": "Preview an adapted mod in a sandbox, then keep or discard it. Last step, after PAN-8463, PAN-8458 and PAN-8460.",
      "rationale": "New issue from the draft order book on loop costs, T3 Code and mods, which the operator releases. It is the last step of the book and needs confirmed isolation, which is still off today.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5517",
      "rank": 365,
      "size": "M",
      "importance": "medium",
      "score": 56,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "terminal-delivery",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Tiered Execution settings save supervisor, call-out and replay options nothing acts on; PlanCard toggle hits a route deleted in PAN-3917.",
      "rationale": "New: Settings promise behavior that does not run and a per-issue toggle calls a deleted route. The ask (wire or remove each setting) is concrete, so it sits beside comparable medium Settings work.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3179",
      "rank": 366,
      "size": "M",
      "importance": "high",
      "score": 74,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "merge-door",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "A UAT promote is complete at merge time with no production-reach check, so members read shipped while prod serves the old build.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3130",
      "rank": 367,
      "size": "S",
      "importance": "high",
      "score": 74,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "Identifier-joined write paths have no containment assertion, so a crafted issue or agent id could redirect a canonical write.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3047",
      "rank": 368,
      "size": "XS",
      "importance": "high",
      "score": 74,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "post-merge-closeout",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "swarm-strike",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Strike-branch teardown uses --is-ancestor, which cannot see a squash merge, so all 96 strike/* branches survive as residue.",
      "rationale": "Rank held at 216. The blocker PAN-2828 closed as a duplicate of the already-fixed #2907, so the squash-aware containment check this issue was waiting on now exists and can simply be reused: verifyStrikeBranchMergedIntoMain (src/cli/commands/strike-merge-verification.ts:76) resolves merged-PR and content equivalence. The defect itself is unchanged and still live — localBranchMergedState at src/lib/lifecycle/teardown-workspace.ts:466 and the remote check at :529 both still gate on git merge-base --is-ancestor, which no squash merge can satisfy, so every strike branch is preserved as residue. It stays below the availability and merge-integrity tier because 96 stale branches are inert, but it is now an unblocked XS reuse rather than blocked work.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3046",
      "rank": 369,
      "size": "XS",
      "importance": "high",
      "score": 74,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "conversation-runtime",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "pan exits with ERR_UNHANDLED_REJECTION when the PostHog shutdown flush times out, so callers read a successful merge handoff as failure.",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-1711",
      "rank": 370,
      "size": "S",
      "importance": "high",
      "score": 74,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "Dashboard event-loop stalls under load force watchdog restarts; the root cause behind the PAN-3522 churn and the 0.5-1.5s API latencies.",
      "rationale": "Re-ranked up (prior rank 267, score 55). Since the last pass this became the root cause behind a whole cluster of new incidents — PAN-3522's watchdog restart-churn, PAN-2905's steady-state latency, and the PAN-3524 verification storm all present as event-loop starvation. The manifest also now flags it ready. Fixing the stalls removes the trigger for several downstream failures rather than one symptom.",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-7097",
      "rank": 371,
      "size": "M",
      "importance": "medium",
      "score": 54,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "merge-door",
          "source": "ai-inferred",
          "confidence": 0.8
        },
        {
          "zone": "post-merge-closeout",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Merge door refuses PRs reviewed from external worktrees; merge via the forge only. The branch record it needs landed in PAN-7003.",
      "rationale": "Rank held: the issue was updated, but its scope is the same. The branch record it reads is on main, so it can start. Merging the pull request on the forge is a working fallback, which keeps it below the merge and review bug fixes. PAN-7222 is related, but covers pull requests that never get a review.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3667",
      "rank": 372,
      "size": "M",
      "importance": "high",
      "score": 72,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "agent-liveness",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "cliproxy",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "model-catalog",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "CLIProxy has no cross-family remap, so every Anthropic-pinned subagent dies at spawn in a proxied session; stopgap is hand-written.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5435",
      "rank": 373,
      "size": "M",
      "importance": "medium",
      "score": 52,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "agent-hooks",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "React Compiler burn-down for app shell, pages, hooks, lib: 67 skips, 100 memo sites. Do first; hooks feed all groups. Unblocked.",
      "rationale": "PAN-4561 (React 19 + compiler) merged on 2026-11-16, so this first burn-down group is now buildable and moves into the parent's freed slot at 226.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5532",
      "rank": 374,
      "size": "S",
      "importance": "medium",
      "score": 52,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "conversation-list",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Six dashboard UI bugs where text or filters disagree with code: Experimental copy, Cycle filter, No PR chip, Merging label, palette.",
      "rationale": "New, self-contained UI correctness batch found while planning PAN-5474; ranked with other medium dashboard fixes because each item misleads the operator but none blocks the pipeline.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6019",
      "rank": 375,
      "size": "S",
      "importance": "medium",
      "score": 54,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "composer-chat",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "workspace-docker",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Sonner Toaster ignores dashboard theme and permission toasts cover the composer and fire for the on-screen conversation.",
      "rationale": "New bug found while reviewing PAN-6014 with clear fixes and Playwright acceptance; small dashboard polish, so it sits with the other small mid-tier UI bugs.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5551",
      "rank": 376,
      "size": "S",
      "importance": "medium",
      "score": 54,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "agent-liveness",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "flywheel",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Emergency stop writes a flywheel pause nothing reads and its toast names a missing control; no CLI clears the Deacon freeze.",
      "rationale": "New: dead state plus a missing CLI clear path in the emergency-stop recovery flow; operator-facing safety control, ranked with the other medium dashboard-behaviour bugs.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5555",
      "rank": 377,
      "size": "S",
      "importance": "medium",
      "score": 52,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "spanning-members",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "add-repo parses repo-groups.yaml by regex: block lists and hyphenated groups fail; auto-detect needs workspaces_dir.",
      "rationale": "New: progressive-polyrepo add-repo fails on the documented YAML shape and default workspaces folder; contained fix (use the yaml package), blocks accurate PAN-5482 docs.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4575",
      "rank": 378,
      "size": "S",
      "importance": "high",
      "score": 72,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "acp-harness",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Kimi ACP cancel is sent with id:\"\" and rejected, so interrupts never stop Kimi; late chunks land after turn_completed. Unblocked.",
      "rationale": "Source-verified cause: effect-acp serializes every notification with an empty id, so session/cancel never reaches Kimi, the provider keeps generating and spending, and 318 late chunks render after turn_completed. Its prerequisite PAN-4563 (replay fixture and pinned host-replay test) merged in #4576, so the dependency is cleared; the rank stays at 224 because it already sat in the high tier with peers of equal score and nothing else about the issue changed.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5552",
      "rank": 379,
      "size": "S",
      "importance": "medium",
      "score": 50,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "pan docs disable/enable: default session scope does nothing and project scope acts global; DOCS-RAG.md names wrong keys.",
      "rationale": "New: scope plumbing bug where the default flag silently no-ops and project scope disables docs everywhere; small, self-contained.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-7859",
      "rank": 380,
      "size": "L",
      "importance": "medium",
      "score": 46,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "tts-voice",
          "source": "ai-inferred",
          "confidence": 0.9
        }
      ],
      "why": "Talk 1/4: local voice engine with check, download and removal. First step, the trial, needs an operator yes (heat, 21 GB).",
      "rationale": "New issue. The operator chose to build Talk, but it is experimental and off by default. The missing trial needs the repaired cooling and a yes, and a licence question is open.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-7860",
      "rank": 381,
      "size": "L",
      "importance": "medium",
      "score": 44,
      "condition": "ok",
      "dependsOn": [
        "PAN-7859"
      ],
      "zones": [
        {
          "zone": "composer-chat",
          "source": "ai-inferred",
          "confidence": 0.6
        },
        {
          "zone": "tts-voice",
          "source": "ai-inferred",
          "confidence": 0.9
        }
      ],
      "why": "Talk 2/4: talk with the agent in a conversation, docked above the message box. Waits for the engine PAN-7859.",
      "rationale": "New issue. This is the part a person uses; it waits for the engine in PAN-7859.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-7861",
      "rank": 382,
      "size": "M",
      "importance": "low",
      "score": 38,
      "condition": "ok",
      "dependsOn": [
        "PAN-7860"
      ],
      "zones": [
        {
          "zone": "anywhere-account",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "tts-voice",
          "source": "ai-inferred",
          "confidence": 0.8
        }
      ],
      "why": "Talk 3/4: talk from the phone or through a linked computer that can run Haru. Waits for PAN-7860.",
      "rationale": "New issue. It widens Talk to devices that cannot run Haru, after PAN-7860.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-7862",
      "rank": 383,
      "size": "M",
      "importance": "low",
      "score": 36,
      "condition": "ok",
      "dependsOn": [
        "PAN-7860"
      ],
      "zones": [
        {
          "zone": "tts-voice",
          "source": "ai-inferred",
          "confidence": 0.9
        }
      ],
      "why": "Talk 4/4: designed voices or your own clip, with a consent tick the server checks. Waits for PAN-7860.",
      "rationale": "New issue. The last part of Talk, after PAN-7860.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5553",
      "rank": 384,
      "size": "M",
      "importance": "medium",
      "score": 46,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "pan artifacts share is a stub, printed /s/ wrapper URL has no route, and the briefing names an invalid command.",
      "rationale": "New: three artifact-command gaps (stub share, dead wrapper URL, wrong briefing line); the briefing fix is trivial, the rest needs an implement-or-hide decision.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5116",
      "rank": 385,
      "size": "S",
      "importance": "high",
      "score": 68,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "acp-harness",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "reload-deploy",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "restart-all closes the pane but the launcher ignores SIGHUP, so the old ACP host and agent child keep running; stop runtime first.",
      "rationale": "New bug found during PAN-5078 verification: a process leak on every ACP conversation restart-all. Clear root cause and fix; ranked beside other ACP and leaked-process bugs (PAN-4575, PAN-3510).",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5549",
      "rank": 386,
      "size": "XS",
      "importance": "medium",
      "score": 48,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "pan restore never restores the agents folder that pan sync backs up; backups list it but restore skips it.",
      "rationale": "New: one-line mapping gap in restore.ts; cheap fix that makes the sync backup round-trip complete.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6021",
      "rank": 387,
      "size": "S",
      "importance": "medium",
      "score": 48,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "review-pipeline",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Re-review follow-ups to PAN-6014 inline permission cards: wrapped commands, no-description prompts, trailing ellipsis, dismiss key.",
      "rationale": "Dependency PAN-6014 merged (#6018), so the Needs-you conversation-view routing it builds on has landed; rank held.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3510",
      "rank": 388,
      "size": "S",
      "importance": "high",
      "score": 72,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "workspace-docker",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Agent stop leaves detached docker-run test containers alive for hours, contending with other agents' quality gates.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4616",
      "rank": 389,
      "size": "S",
      "importance": "medium",
      "score": 58,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "github-api",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "merge-door",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "After PAN-4614 lands, check whether GitHub mergeable honors merge=union; if not, plan a merge-gate fallback",
      "rationale": "New issue: an observation follow-up to in-pipeline PAN-4614; ranked mid-tier because it only matters if GitHub ignores union, and any fallback touches the merge gate's trust boundary and needs its own plan.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4747",
      "rank": 390,
      "size": "S",
      "importance": "high",
      "score": 62,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "reload-deploy",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Two pan reloads built into the same generation slot 12s apart; restart lock taken over early, first build died on TS6053.",
      "rationale": "New issue: the restart lock let a second reload into a generation slot mid-build; no bad build went live, so it sits just below the Fly token bug and near the reload cluster (PAN-3508 at 206).",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3355",
      "rank": 391,
      "size": "XS",
      "importance": "high",
      "score": 72,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "agent-liveness",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "terminal-delivery",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "sessionExists collapses 'no such session' and 'could not ask' into false, so callers read not-running when liveness is unknown.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4348",
      "rank": 392,
      "size": "S",
      "importance": "medium",
      "score": 60,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "xbrief-planning",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Verification emits warn-first evidence of changed files outside every item's files_scope, so scope creep is visible",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3218",
      "rank": 393,
      "size": "S",
      "importance": "high",
      "score": 72,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "No release-drift signal: an install-breaking fix sat merged and unpublished for ~9 hours with nothing surfacing it.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6429",
      "rank": 394,
      "size": "S",
      "importance": "high",
      "score": 70,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "release-tooling",
          "source": "ai-inferred",
          "confidence": 0.6
        }
      ],
      "why": "release.yml publishes packages serially; npm review holds stack past the 45-min wait, so v0.96.1 needed a manual rerun.",
      "rationale": "New issue since the prior run: every stable release can fail at npm publish and need a manual gh run rerun; the fix (publish all, then wait) is small and contained, so it sits beside the related release-drift item PAN-3218.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3210",
      "rank": 395,
      "size": "XS",
      "importance": "high",
      "score": 72,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "post-merge-closeout",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "workspace-docker",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Close-out teardown scopes by compose project while the guard scopes by working_dir, so an unprefixed dead init container blocks it.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5848",
      "rank": 396,
      "size": "XL",
      "importance": "medium",
      "score": 58,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "Epic: Resources page overhaul. Layout approved (PAN-5857); linked machines: local page plus strip, no switcher. Container only.",
      "rationale": "Epic container ranked by its children; rank unchanged. New child PAN-5897 (Capacity section) was split out of PAN-5840; the bug children PAN-5842/5843/5844 have merged.",
      "gate": "auto",
      "planning": "auto",
      "isEpic": true
    },
    {
      "issue": "PAN-3108",
      "rank": 397,
      "size": "XS",
      "importance": "high",
      "score": 72,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "costs",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "dashboard.log reached 867MB with no rotation — disk cost and un-greppable incident logs exactly when they're needed.",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-3094",
      "rank": 398,
      "size": "XS",
      "importance": "high",
      "score": 72,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "pan done's merge fallback still force-pushes a fast-forwardable branch, so a rejected push leaves completion half-done.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3012",
      "rank": 399,
      "size": "M",
      "importance": "high",
      "score": 72,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "conversation-runtime",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Archiving preserves the pointer, not the data: harnesses delete session JSONL on their own schedule and the conversation is unrecoverable.",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-3627",
      "rank": 400,
      "size": "XS",
      "importance": "high",
      "score": 70,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "backlog-sequencer",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "connect-integrations",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "backlog-auto-trigger throws on a legitimately empty manifest, so a plain npx @overdeck/core in a non-project dir prints a stack trace.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4346",
      "rank": 401,
      "size": "S",
      "importance": "medium",
      "score": 58,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "Byte ratchet on the always-loaded rules bundle (40 KB, no ceiling); seeded at current size, growth forbidden",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3235",
      "rank": 402,
      "size": "S",
      "importance": "high",
      "score": 70,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "terminal-delivery",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Render and answer agent pane-choice menus on the decision card; PAN-3228 shipped the core and CLI, the dashboard UX remains.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4203",
      "rank": 403,
      "size": "L",
      "importance": "high",
      "score": 62,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "conversation-runtime",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "xbrief-planning",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Operator-requested pan replan + right-click Replan: API-archive stale branch, verify, reset, comment, auto-replan from main.",
      "rationale": "Its only blocker PAN-4198 merged (PR #4220) and closed on 2026-09-27, so the Replan menu entry is now unblocked and takes the parent's freed rank 246.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3789",
      "rank": 404,
      "size": "L",
      "importance": "medium",
      "score": 58,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [
        {
          "zone": "mcp-surface",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "MCP servers configured in standalone Codex never reach Overdeck conversations; no setup, auth or lifecycle story across harnesses",
      "rationale": "New this pass. initCodexHome() rewrites the managed config.toml on every launch and only emits servers passed through opts.mcpServers, so an isolated CODEX_HOME conversation sees none of the operator’s configured servers — this blocked a live MYN task whose repo instructions require Linear MCP. Real gap, but the ask spans provisioning, authentication, lifecycle visibility and cross-harness parity with no PRD, so it is marked needs-refinement and ranked in the enhancement tier rather than the substrate tier.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3175",
      "rank": 405,
      "size": "M",
      "importance": "high",
      "score": 70,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "merge-door",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Merge-train ordering derives conflicts from file overlap alone, so semantically dependent members batch in any order and break the schema.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6075",
      "rank": 406,
      "size": "M",
      "importance": "medium",
      "score": 58,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "gitlab-forge",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "merge-door",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Single-repo GitLab MRs auto-merge only with a server-recorded approval at the reviewed head; split from PAN-6070.",
      "rationale": "New issue split from in-pipeline PAN-6070 (decision D1). It extends the PAN-5786 reviewed-heads record to single-repo GitLab so an approval cannot carry over to unreviewed pushes; ranked beside other merge-train work.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3332",
      "rank": 407,
      "size": "S",
      "importance": "high",
      "score": 68,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "A detached slash-command spawn died in 150ms while the UI kept saying 'running in the background'; the activity must own its outcome.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4426",
      "rank": 408,
      "size": "M",
      "importance": "medium",
      "score": 58,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "deft-sageox",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Dashboard controls for Deft Directive detection and managed mode over the PAN-3943 library; blocker has closed",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4345",
      "rank": 409,
      "size": "XS",
      "importance": "medium",
      "score": 54,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "Terse gate-integrity rule (fix the work, never the gate) plus a Rule Authority note in rule authoring",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3013",
      "rank": 410,
      "size": "XS",
      "importance": "high",
      "score": 68,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "agent-hooks",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "mcp-surface",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Role-spawn wrote 26 session-scoped hook paths into the durable ~/.claude/settings.json; they fail on every Linear tool call forever.",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-4530",
      "rank": 411,
      "size": "XS",
      "importance": "medium",
      "score": 58,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "flywheel",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "skills",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Flywheel skill: define 'pipeline clear', go idle with conversation open, and never stop on a stuck pipeline",
      "rationale": "Operator decision 2026-10-04 with replacement text drafted in the body. Skill-text only, but it stops the loop from going quiet on a stuck pipeline, which otherwise reads the same as a clear one.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3533",
      "rank": 412,
      "size": "L",
      "importance": "high",
      "score": 66,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "agent-isolation",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "No per-project resource partitioning, so one project's docker stacks and installs starve another project's pipeline and the dashboard.",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-3107",
      "rank": 413,
      "size": "S",
      "importance": "high",
      "score": 66,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "host-memory",
          "source": "ai-inferred",
          "confidence": 0.6
        }
      ],
      "why": "OOM spikes are unattributable after the fact; productize the machine-local memory-attribution census stopgap.",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-4512",
      "rank": 414,
      "size": "M",
      "importance": "medium",
      "score": 52,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [
        {
          "zone": "connect-integrations",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Tier escalation config is shown but nothing fires it since the Cut; choose a trigger, persist tierOverrides, re-dispatch",
      "rationale": "PAN-4257 (its blocker) closed, so the pure decideEscalation exists again. Trigger choice is still open in the body, so condition is needs-refinement; Settings currently implies escalation runs.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4510",
      "rank": 415,
      "size": "S",
      "importance": "medium",
      "score": 48,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "stage-dock",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Show effort on issue-view agent rows, conversation rows and Agents-page conversation entries; split from closed PAN-4259",
      "rationale": "Its blocker PAN-4259 closed and supplied the shared label helper, so this display-only follow-up is unblocked. Medium-low value: effort is already visible in the composer chip.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2190",
      "rank": 416,
      "size": "L",
      "importance": "high",
      "score": 76,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "stage-dock",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "workspace-docker",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Decompose routes/workspaces/merge-ops.ts (1,925 lines)",
      "rationale": "Decompose merge-ops.ts (1,925 lines) — new god file from the workspaces split; supervised handoff only.",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-2233",
      "rank": 417,
      "size": "L",
      "importance": "high",
      "score": 76,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "merge-door",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "workspace-docker",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "decompose merge-agent.ts (1,414 lines) into focused modules",
      "rationale": "Decompose merge-agent.ts (1,414 lines) into focused modules; supervised handoff only.",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-2186",
      "rank": 418,
      "size": "S",
      "importance": "high",
      "score": 68,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "flywheel",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "post-merge-closeout",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "review-pipeline",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Rescoped: after a merge the pending auto-merge row must clear and tracker labels must match the merged PR. Label-retry half is PAN-3557.",
      "rationale": "Rank changed from 400 to 266: the 2026-09-26 rescope comment relocates both halves to the merge-train cooldown queue (auto-merge-scheduler.ts) and postMergeLifecycle in merge-agent.ts, which gives a concrete goal, so condition moves to ok; the substrate-improvement label sets a high-importance floor.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4632",
      "rank": 419,
      "size": "S",
      "importance": "medium",
      "score": 56,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "Markdown chip 'Open in File Manager' xdg-opens the file in its MIME app and sticks as the left-click default; drop it, repair stored pref.",
      "rationale": "New issue with a concrete fix and checkable acceptance criteria; it repairs a dashboard default that silently breaks every later markdown-chip click, and the replacement 'Open containing folder' item already landed, so it ranks with peer medium-sized UX bugs.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2242",
      "rank": 420,
      "size": "S",
      "importance": "high",
      "score": 75,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "xbrief-planning",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Unidentified duplicate caller fires complete-planning in pairs every ~2 minutes (perpetual loop while session survives)",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4926",
      "rank": 421,
      "size": "XS",
      "importance": "medium",
      "score": 64,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "github-api",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "pan down SIGTERMs the smee pidfile PID without verifying it is smee; a reused PID kills an unrelated process. XS guard + test.",
      "rationale": "New since prior run: a small safety fix with an exact recipe (reuse the isSmeeCommand cmdline guard), placed in the free rank 269 slot.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2243",
      "rank": 422,
      "size": "S",
      "importance": "high",
      "score": 75,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "xbrief-planning",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "pan plan finalize: CLI aborts complete-planning at 90s while the server handler legitimately finishes later (false ✖ Failed)",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2202",
      "rank": 423,
      "size": "S",
      "importance": "high",
      "score": 74,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "xbrief-planning",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "complete-planning silently skips spec promotion on a dead session's unanswered AskUserQuestion",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2237",
      "rank": 424,
      "size": "S",
      "importance": "high",
      "score": 74,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "xbrief-planning",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "pan plan done swallows vbrief quality lint details",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4811",
      "rank": 425,
      "size": "M",
      "importance": "medium",
      "score": 48,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "lanes",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "remote-fly",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Lanes on a new Fly VM plus gauntlet.fly.max_vms cap; PAN-4743 landed the Fly target door, so this is now unblocked.",
      "rationale": "Moved up from rank 277 into the vacated PAN-4743 slot: its only dependency PAN-4743 closed as completed on 2026-11-02, so startFlyTarget exists and lane provisioning can start.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5079",
      "rank": 426,
      "size": "S",
      "importance": "high",
      "score": 68,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "xbrief-planning",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "pan task claim/cancel/done write any id, so a typo leaves a stray row in the committed continue file an agent can't remove.",
      "rationale": "Pipeline-integrity bug: the continue file gates pan done, and the role prompt forbids hand edits, so a typo can wedge completion. The fix copies show's existing check into the write verbs.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-7675",
      "rank": 427,
      "size": "M",
      "importance": "medium",
      "score": 48,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "connect-integrations",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Put the Slack app into the Slack Marketplace. Parked on 2026-12-29: the submission needs the operator's yes in words.",
      "rationale": "Rank held; the issue now carries the parked label, so nothing starts before the operator takes it out of parking.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5446",
      "rank": 428,
      "size": "S",
      "importance": "medium",
      "score": 56,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "7 CodeRabbit findings on merged PAN-4590 sast gate; 2 Major: dirty scans not bound to tree, incomplete scans reported as scanned",
      "rationale": "New follow-up to the merged PAN-4590 Semgrep gate. Two findings are correctness issues in an advisory-by-default gate, so it ranks medium, ahead of the low-importance Semgrep UI children.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6569",
      "rank": 429,
      "size": "M",
      "importance": "medium",
      "score": 56,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "connect-integrations",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Delegated Linear starts read the issue with the personal Linear key, so a second Linear workspace on one machine cannot start work.",
      "rationale": "New bug from the PAN-6150 live check; it limits each machine to one Linear workspace, so it sits in the Linear agent cluster after PAN-6150.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4778",
      "rank": 430,
      "size": "S",
      "importance": "medium",
      "score": 50,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "ci-workflows",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "remote-fly",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Workspace-image CI never published: wrong Fly app, fly not on PATH, no FLY_API_TOKEN (operator). Fly VMs run a June image.",
      "rationale": "New, found while planning PAN-4682; sits next to it because both fix the Fly image path, and until it ships Fly VMs miss the #4652/#4296 Dockerfile changes. Workflow edits need an SSH push and the secret needs an operator.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6570",
      "rank": 431,
      "size": "XS",
      "importance": "medium",
      "score": 50,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "connect-integrations",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Linear start-failure text says \"delegate again\", which opens no new session; point users at an @Overdeck mention instead.",
      "rationale": "New small text and docs fix found in the PAN-6150 live check; ranked with the Linear agent cluster.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2211",
      "rank": 432,
      "size": "M",
      "importance": "high",
      "score": 74,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "swarm-strike",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "writeSwarmSlotCompletion has no production caller; pan done in a slot workspace must record it. Swarm is dormant (Cut D11).",
      "rationale": "Rank held at 280; triage sharpened the fix to one missing caller; siblings PAN-2212/2213 closed.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-570",
      "rank": 433,
      "size": "XS",
      "importance": "medium",
      "score": 50,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [
        {
          "zone": "costs",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "PLAN badge on plan-covered costs; PAN-6056 (#6107) shipped a PLAN badge in the Usage page, so verify and likely close.",
      "rationale": "Rank unchanged; S3 (PAN-6056) merged with a PLAN badge in its breakdown tabs, so this issue may already be delivered and needs a check before anyone picks it up.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2210",
      "rank": 434,
      "size": "M",
      "importance": "high",
      "score": 74,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "connect-integrations",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "review-pipeline",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "swarm-strike",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Rewritten pan done has no slot handling: a slot agent takes the issue-level PR/review path. Must record slot completion only.",
      "rationale": "Rank held at 281; triage confirms the risk is sharper post-Cut because pan done has no slot branch at all.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6574",
      "rank": 435,
      "size": "XS",
      "importance": "medium",
      "score": 44,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "bots",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "connect-integrations",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Linear integration member list returns app users (Linear bot, Overdeck app); filter app and deactivated users from the picker.",
      "rationale": "New small query filter found in the PAN-6150 live check, follow-up to the PAN-6528 member listing.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2754",
      "rank": 436,
      "size": "S",
      "importance": "high",
      "score": 73,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "swarm-strike",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "\u0060always\u0060 is inert",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6638",
      "rank": 437,
      "size": "M",
      "importance": "medium",
      "score": 52,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "connect-integrations",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "8 CodeRabbit findings (2 Major) on merged Jira delegation PR #6637: unverified stop state, completion needs intermediate state.",
      "rationale": "New auto-filed follow-up to the just-merged PAN-6508; two Major lifecycle findings, ranked beside PAN-6508 and the sibling PAN-6636.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-7977",
      "rank": 438,
      "size": "L",
      "importance": "medium",
      "score": 44,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "anywhere-account",
          "source": "ai-inferred",
          "confidence": 0.8
        },
        {
          "zone": "connect-integrations",
          "source": "ai-inferred",
          "confidence": 0.8
        }
      ],
      "why": "Move a Slack, Linear or Google Chat installation to another machine when the old one is removed, without a new approval.",
      "rationale": "New issue, split from PAN-7909 and placed with the other integration follow-ups. A way around exists (connect again before the removal), the work is large, and a changed privacy sentence needs the operator's yes.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2809",
      "rank": 439,
      "size": "M",
      "importance": "high",
      "score": 73,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "terminal-delivery",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "workspace-docker",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Live-terminal Playwright UAT blocked in containerized workspaces (node-pty musl/glibc mismatch + Vite/Traefik WS Origin 403)",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6636",
      "rank": 440,
      "size": "M",
      "importance": "medium",
      "score": 52,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "bots",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "connect-integrations",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "8 CodeRabbit findings (1 Major) on merged Slack bot PR #6634: failed account registration leaves an active Slack install.",
      "rationale": "New auto-filed follow-up to the just-merged PAN-6141; one Major install-lifecycle finding, ranked beside the Slack children it hardens.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6632",
      "rank": 441,
      "size": "S",
      "importance": "medium",
      "score": 40,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "anywhere-account",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "connect-integrations",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Add-trigger dialog can't create Jira triggers yet; UI follow-up to PAN-6508, now merged, so it can start. Mockup first.",
      "rationale": "PAN-6508 merged in PR #6637, so this Jira trigger dialog follow-up is unblocked and keeps its rank beside it.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-7887",
      "rank": 442,
      "size": "M",
      "importance": "low",
      "score": 38,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "approval-gate",
          "source": "ai-inferred",
          "confidence": 0.4
        }
      ],
      "why": "Phone app: Approve and Open buttons on the notification of a waiting message. The gate is merged; needs an app release.",
      "rationale": "Rank held; the gate PAN-7881 has merged. Tapping the notification already opens the entry, so the buttons only save a step.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-7950",
      "rank": 443,
      "size": "M",
      "importance": "medium",
      "score": 46,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "mobile-app",
          "source": "ai-inferred",
          "confidence": 0.7
        }
      ],
      "why": "Phone: read long turns, step in, follow child agents. Four children build on it. Its base PAN-7945 is done.",
      "rationale": "Rank held. PAN-7945 has closed, so it can start now. Four children build on it.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-7948",
      "rank": 444,
      "size": "M",
      "importance": "medium",
      "score": 45,
      "condition": "ok",
      "dependsOn": [
        "PAN-7947"
      ],
      "zones": [
        {
          "zone": "mobile-app",
          "source": "ai-inferred",
          "confidence": 0.7
        }
      ],
      "why": "Phone: start a task with machine, project, branch, agent and model. After PAN-7947.",
      "rationale": "Rank held. The operator reviewed the design, so the open question is gone. The composer PAN-7949 builds on it.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-7949",
      "rank": 445,
      "size": "L",
      "importance": "medium",
      "score": 44,
      "condition": "ok",
      "dependsOn": [
        "PAN-7948"
      ],
      "zones": [
        {
          "zone": "mobile-app",
          "source": "ai-inferred",
          "confidence": 0.7
        }
      ],
      "why": "Phone composer: photos, dictation, mentions, drafts, queue. After PAN-7948; Talk itself comes from PAN-7861.",
      "rationale": "Rank held. The operator reviewed the design, so the open question is gone. It follows PAN-7948 in the build order.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-7958",
      "rank": 446,
      "size": "L",
      "importance": "medium",
      "score": 44,
      "condition": "ok",
      "dependsOn": [
        "PAN-7944",
        "PAN-7946"
      ],
      "zones": [
        {
          "zone": "mobile-app",
          "source": "ai-inferred",
          "confidence": 0.6
        }
      ],
      "why": "Phone: notifications, widgets, live activity. After PAN-7944 and PAN-7946; its approval buttons come from PAN-7887.",
      "rationale": "Rank held. The operator reviewed the design, so the open question is gone. The body does not name PAN-7887 as a prerequisite, so that edge is only a suggestion now.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-7951",
      "rank": 447,
      "size": "M",
      "importance": "medium",
      "score": 42,
      "condition": "ok",
      "dependsOn": [
        "PAN-7950"
      ],
      "zones": [
        {
          "zone": "mobile-app",
          "source": "ai-inferred",
          "confidence": 0.6
        }
      ],
      "why": "Phone: browse files, review changes and attach lines to a message. After PAN-7950.",
      "rationale": "Rank held. The operator reviewed the design, so the open question is gone. Git and pull request reviews build on it.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-7953",
      "rank": 448,
      "size": "L",
      "importance": "medium",
      "score": 42,
      "condition": "ok",
      "dependsOn": [
        "PAN-7951"
      ],
      "zones": [
        {
          "zone": "mobile-app",
          "source": "ai-inferred",
          "confidence": 0.6
        }
      ],
      "why": "Phone: read checks and submit a pull request review. After PAN-7951.",
      "rationale": "Rank held. The operator reviewed the design, so the open question is gone. It follows PAN-7951 in the build order.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-7954",
      "rank": 449,
      "size": "M",
      "importance": "medium",
      "score": 42,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "mobile-app",
          "source": "ai-inferred",
          "confidence": 0.6
        }
      ],
      "why": "Phone: issues, pipeline progress and workflow runs from Projects. Its base PAN-7945 is done.",
      "rationale": "Rank held. PAN-7945 has closed, and it needed only that navigation, so it can start now.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-7955",
      "rank": 450,
      "size": "M",
      "importance": "medium",
      "score": 40,
      "condition": "ok",
      "dependsOn": [
        "PAN-7950"
      ],
      "zones": [
        {
          "zone": "mobile-app",
          "source": "ai-inferred",
          "confidence": 0.6
        }
      ],
      "why": "Phone: terminal of a workspace with control keys and safe paste. After PAN-7950.",
      "rationale": "Rank held. The operator reviewed the design, so the open question is gone. It follows PAN-7950 in the build order.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-7952",
      "rank": 451,
      "size": "M",
      "importance": "low",
      "score": 38,
      "condition": "ok",
      "dependsOn": [
        "PAN-7951"
      ],
      "zones": [
        {
          "zone": "mobile-app",
          "source": "ai-inferred",
          "confidence": 0.6
        }
      ],
      "why": "Phone: commit selected work and open a pull request, managed branches protected. After PAN-7951.",
      "rationale": "Rank held. The operator reviewed the design, so the open question is gone. It follows PAN-7951 in the build order.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-7956",
      "rank": 452,
      "size": "M",
      "importance": "low",
      "score": 38,
      "condition": "ok",
      "dependsOn": [
        "PAN-7950"
      ],
      "zones": [
        {
          "zone": "browser-host",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "mobile-app",
          "source": "ai-inferred",
          "confidence": 0.6
        }
      ],
      "why": "Phone: preview a running app and return to the same conversation. After PAN-7950.",
      "rationale": "Rank held. The operator reviewed the design, so the open question is gone. It follows PAN-7950 in the build order.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-7957",
      "rank": 453,
      "size": "M",
      "importance": "low",
      "score": 36,
      "condition": "ok",
      "dependsOn": [
        "PAN-7950"
      ],
      "zones": [
        {
          "zone": "mobile-app",
          "source": "ai-inferred",
          "confidence": 0.6
        }
      ],
      "why": "Phone: scheduled messages, guest access and sharing. After PAN-7950; guest messages come from PAN-7885.",
      "rationale": "Rank held. The operator reviewed the design, so the open question is gone. It follows PAN-7950 in the build order.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-7959",
      "rank": 454,
      "size": "M",
      "importance": "low",
      "score": 38,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "mobile-app",
          "source": "ai-inferred",
          "confidence": 0.6
        }
      ],
      "why": "Phone: usage, preferences and redacted diagnostics of a slow phone. PAN-7945 and the theme picker are done.",
      "rationale": "Rank held. PAN-7975 and PAN-7945 have closed, so it can start now.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-7960",
      "rank": 455,
      "size": "M",
      "importance": "medium",
      "score": 40,
      "condition": "ok",
      "dependsOn": [
        "PAN-6335",
        "PAN-7887",
        "PAN-7949",
        "PAN-7952",
        "PAN-7953",
        "PAN-7954",
        "PAN-7955",
        "PAN-7956",
        "PAN-7957",
        "PAN-7958",
        "PAN-7959",
        "PAN-7961"
      ],
      "zones": [
        {
          "zone": "mobile-app",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Check the redesigned phone flows on iOS and Android, with accessibility and reconnect. After the other children.",
      "rationale": "Rank held. Nothing in the order changed; the phone findings of the accessibility review are in PAN-8435 and PAN-8436 and should be known before this final proof.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8435",
      "rank": 456,
      "size": "XS",
      "importance": "low",
      "score": 34,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "accessibility",
          "source": "ai-inferred",
          "confidence": 0.3
        },
        {
          "zone": "mobile-app",
          "source": "ai-inferred",
          "confidence": 0.6
        }
      ],
      "why": "Accessibility H, phone: heading levels are skipped and the message box is 36 px high. Nobody is shut out.",
      "rationale": "New repair ticket of the accessibility review PAN-7927, placed beside the phone proof PAN-7960. Both findings are of the lowest severity.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8436",
      "rank": 457,
      "size": "S",
      "importance": "medium",
      "score": 38,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "mobile-app",
          "source": "ai-inferred",
          "confidence": 0.3
        }
      ],
      "why": "Test VoiceOver on a Mac and an iPhone. An agent cannot do it: the phone part needs a person with an iPhone.",
      "rationale": "New ticket of the accessibility review PAN-7927. It is a test by hand; its result is more useful after PAN-8428 and PAN-8432.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-7676",
      "rank": 458,
      "size": "M",
      "importance": "low",
      "score": 36,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "connect-integrations",
          "source": "ai-inferred",
          "confidence": 0.4
        }
      ],
      "why": "Put the Google Chat app into the Google Marketplace. Parked on 2026-12-29: the submission needs the operator's yes in words.",
      "rationale": "Rank held; the issue is parked, and the submission needs the operator's yes in words.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1766",
      "rank": 459,
      "size": "S",
      "importance": "high",
      "score": 72,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "agent-hooks",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "agent-liveness",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "work agents hang on Claude Code settings-file protection when editing .claude/**",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6573",
      "rank": 460,
      "size": "S",
      "importance": "medium",
      "score": 50,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "reload-deploy",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Running dashboard ignores a CLI pan account login until restart, so the machine stays out of the overdeck.ai directory.",
      "rationale": "New bug from the PAN-6150 live check; contained account-state reload with a clear expected behavior.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6553",
      "rank": 461,
      "size": "M",
      "importance": "medium",
      "score": 45,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "conversation-runtime",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "8 unsettled CodeRabbit findings on merged budgets PR #6552 (resume/handoff ordering, budget validation). Fix or close each.",
      "rationale": "New follow-up from PAN-6517: several Major findings touch destructive resume and handoff ordering under budget holds, so it sits right after its parent.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4853",
      "rank": 462,
      "size": "M",
      "importance": "low",
      "score": 40,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "deft-sageox",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "SageOx dashboard views (session tab, context trace, project panel); blocked by PAN-4852; session-to-issue mapping is a checkpoint",
      "rationale": "Its blocker PAN-4852 has closed, so the dependency is cleared; rank holds because nothing else about the issue changed.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2266",
      "rank": 463,
      "size": "M",
      "importance": "high",
      "score": 71,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "feat: add zcode harness and make it the default for glm-5.2",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1578",
      "rank": 464,
      "size": "M",
      "importance": "high",
      "score": 71,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "codex-runtime",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "github-api",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "GitHub Copilot CLI as a first-class harness (pipeline peer to Claude Code, Pi, Codex)",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-6576",
      "rank": 465,
      "size": "M",
      "importance": "medium",
      "score": 40,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "Delivery-metrics follow-ups from PR #6560: capture coverage, verdict durability offline, partial 7-day totals, docs. Unblocked.",
      "rationale": "Its only dependency PAN-6519 is now closed, so dependsOn is cleared; rank kept beside the slot PAN-6519 vacated since the follow-ups are medium-impact P3 work.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-466",
      "rank": 466,
      "size": "M",
      "importance": "high",
      "score": 71,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "codex-runtime",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Add QwenCoder CLI as a supported runtime alongside Claude Code and Codex",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6138",
      "rank": 467,
      "size": "L",
      "importance": "low",
      "score": 36,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "browser-host",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Browser P8c: bind certificate trust to the cert Chromium received; needs a design, CDP hides the cert before commit.",
      "rationale": "Rank unchanged; dropped PAN-6044 from dependsOn because it merged and closed.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1311",
      "rank": 468,
      "size": "M",
      "importance": "high",
      "score": 70,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [
        {
          "zone": "swarm-strike",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Swarm: fast-track tier",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-4863",
      "rank": 469,
      "size": "S",
      "importance": "medium",
      "score": 45,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "reload-deploy",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "setup-onboarding",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Manual AC-10 check of Anywhere connect on a real systemd VPS; needs a release shipping \u0060pan connect\u0060 and a human-provisioned VPS.",
      "rationale": "New issue split out of in-pipeline PAN-4774: Fly VMs lack systemd as PID 1, so AC-10 (connect survives logout and reboot) must run on a real VPS against the first release that ships \u0060pan connect\u0060. It is an operator-run verification step, so it takes free rank 307 beside the Anywhere epic and moves no other node.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1246",
      "rank": 470,
      "size": "M",
      "importance": "high",
      "score": 70,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "Perf: projection-cached VCS driver for diff/checkpoint reads (port of t3code #2586)",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1253",
      "rank": 471,
      "size": "M",
      "importance": "high",
      "score": 70,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [
        {
          "zone": "flywheel",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Flywheel: respect issue dependencies before autopicking work",
      "rationale": "Triage: the flywheel is now a loop skill driven by order books / backlog sequence; the dependency-awareness ask may still apply to its pick logic. Rank held.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1357",
      "rank": 472,
      "size": "M",
      "importance": "high",
      "score": 70,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "skills",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Template conversations: load curated skill bundles into a single conversation",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1915",
      "rank": 473,
      "size": "M",
      "importance": "high",
      "score": 69,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "enhancement(security): API key at-rest hardening",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3333",
      "rank": 474,
      "size": "M",
      "importance": "medium",
      "score": 46,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "model-catalog",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "plan-usage",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Model pickers show $/1M, useless under a subscription; show relative plan drain, reading S3's plan-capacity table.",
      "rationale": "Rank unchanged; dropped PAN-6056 from dependsOn because it merged and closed.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8566",
      "rank": 475,
      "size": "M",
      "importance": "medium",
      "score": 42,
      "condition": "needs-refinement",
      "dependsOn": [
        "PAN-8565"
      ],
      "zones": [
        {
          "zone": "acp-harness",
          "source": "ai-inferred",
          "confidence": 0.6
        },
        {
          "zone": "costs",
          "source": "ai-inferred",
          "confidence": 0.4
        },
        {
          "zone": "model-catalog",
          "source": "ai-inferred",
          "confidence": 0.4
        }
      ],
      "why": "Grok Build 2.x, left over from PAN-8565: missing costs, models of other vendors, effort levels. Several points need a decision.",
      "rationale": "New issue. A signed-in turn and a resume are already proved, so the rest is a list of smaller gaps; four of them ask for a decision and Grok 5 needs beta access.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4886",
      "rank": 476,
      "size": "S",
      "importance": "medium",
      "score": 45,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "anywhere-account",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "remote-fly",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Parked: live relay check on Fly. Device codes expire unapproved, so an operator must be present to approve one code.",
      "rationale": "Rank held. The issue is now labelled parked. It needs a scheduled window with the operator, not more agent attempts.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1435",
      "rank": 477,
      "size": "XS",
      "importance": "high",
      "score": 69,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "API keys in ~/.panopticon/config.yaml stored as plaintext",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6071",
      "rank": 478,
      "size": "M",
      "importance": "medium",
      "score": 48,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "browser-host",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Browser P8b: render profile chip menu, cert interstitial and permission prompt in the stream pane; P2, P3 and P8 have landed.",
      "rationale": "Rank unchanged; dropped PAN-6039 from dependsOn because P3 browser chrome merged (#6189) and closed, so no open blocker remains.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8160",
      "rank": 479,
      "size": "L",
      "importance": "medium",
      "score": 58,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "session-vault",
          "source": "ai-inferred",
          "confidence": 0.9
        }
      ],
      "why": "pan vault migrate copies a whole vault to another backend. Must exist before the hosted vault opens. Can start.",
      "rationale": "Rank held. PAN-4297 is closed, so nothing is left before it. The rules for an ended plan promise this way out, so PAN-8162 waits for it.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8161",
      "rank": 480,
      "size": "M",
      "importance": "medium",
      "score": 56,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "session-vault",
          "source": "ai-inferred",
          "confidence": 0.9
        }
      ],
      "why": "Hosted vault in Settings: set up, join, storage used, and why saving stopped. PAN-4297 is closed: can start.",
      "rationale": "Rank held. PAN-4297 is closed, so nothing is left before it. Without it a sync that saves nothing looks like a good one in the dashboard.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8162",
      "rank": 481,
      "size": "M",
      "importance": "medium",
      "score": 56,
      "condition": "ok",
      "dependsOn": [
        "PAN-8160",
        "PAN-8161"
      ],
      "zones": [
        {
          "zone": "anywhere-account",
          "source": "ai-inferred",
          "confidence": 0.7
        },
        {
          "zone": "session-vault",
          "source": "ai-inferred",
          "confidence": 0.7
        }
      ],
      "why": "Create the hosted vault bucket and Worker, check it live, publish the texts. After PAN-8160 and PAN-8161; needs the operator.",
      "rationale": "Rank held. PAN-4297 and PAN-8215 are closed, so PAN-8160 and PAN-8161 are left. The bucket, the Worker, the address and the privacy text each need a yes from the operator.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2350",
      "rank": 482,
      "size": "L",
      "importance": "high",
      "score": 69,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [],
      "why": "Epic rebaselined 2026-09-28; account service and share-service slice 1 built 2026-10-02. Children carry the order.",
      "rationale": "Rank and operator gate held. Children PAN-4645, PAN-4654 and PAN-4650 (conversations across machines) closed as completed on 2026-11-01; remaining children keep their order.",
      "gate": "blocked",
      "planning": "skip",
      "isEpic": true
    },
    {
      "issue": "PAN-1217",
      "rank": 483,
      "size": "XS",
      "importance": "high",
      "score": 69,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "review-pipeline",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Requirements reviewer: classify each AC as in_pr_scope vs whole_feature_scope, only !-block in-PR-scope items",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2079",
      "rank": 484,
      "size": "M",
      "importance": "high",
      "score": 60,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [
        {
          "zone": "costs",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "reload-deploy",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Inbox spine: boot reconciliation (producer #1) is gone; may still be worth pursuing for pending AUQ, cost alerts and other producers",
      "rationale": "Labelled substrate-improvement, so the label floor makes it at least high. Blocker PAN-2077 closed and parent epic PAN-2075 closed. Triage: boot reconciliation, the epic's first producer, is deleted, but the general Inbox-spine idea may still be worth pursuing for other producers (pending AUQ, cost alerts). Lifted from the stale tail; needs a re-scope before pickup. Blocker PAN-2077 closed since the prior run; dependsOn pruned.",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-4204",
      "rank": 485,
      "size": "S",
      "importance": "medium",
      "score": 55,
      "condition": "ok",
      "dependsOn": [
        "PAN-4203"
      ],
      "zones": [
        {
          "zone": "xbrief-planning",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Sync-main conflict error dumps every file path; show the count, a Replan button, and Open workspace only for few conflicts.",
      "rationale": "New issue split from PAN-4198 (part 4). It depends explicitly on PAN-4203 because its main button calls the Replan endpoint, so it sits in the first free slot after PAN-4203. Scope is small and fully located (server message, route payload, two frontend callers, CLI hint), so condition is ok.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1219",
      "rank": 486,
      "size": "M",
      "importance": "high",
      "score": 69,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [
        {
          "zone": "review-pipeline",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Promote across-cycle review state to first-class data (cycle SHA, prior findings) instead of prompt-derived",
      "rationale": "Triage: the record anchor is gone but convergence still reads round artifacts; the SHA-derivation fragility may still apply. Rank held.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1451",
      "rank": 487,
      "size": "M",
      "importance": "high",
      "score": 68,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [
        {
          "zone": "xbrief-planning",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "PAN-1124 follow-up: complete planning-on-main pivot (dropped ACs from scope drift)",
      "rationale": "Triage: planning artifacts now live in .pan/ on the feature branch; verify remaining ACs against that final model. Rank held.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1452",
      "rank": 488,
      "size": "M",
      "importance": "high",
      "score": 68,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "model-catalog",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "reload-deploy",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "review-pipeline",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "PAN-1381 follow-up: per-reviewer restart with model override (architectural mismatch with PAN-1048)",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1553",
      "rank": 489,
      "size": "M",
      "importance": "high",
      "score": 68,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "costs",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Investigate Claude Code Fast mode support (and fast-tier pricing)",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-1479",
      "rank": 490,
      "size": "M",
      "importance": "high",
      "score": 68,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "RTK: Add telemetry to measure token savings from bash output compression",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2720",
      "rank": 491,
      "size": "M",
      "importance": "high",
      "score": 67,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "swarm-strike",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "File-size ratchet counts lines, so it rewards line-packing on the god files it means to improve",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6310",
      "rank": 492,
      "size": "M",
      "importance": "medium",
      "score": 40,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "browser-host",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "desktop-app",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Native desktop tabs: Electron cancels confirm/alert/prompt; bridge them to the person or agent. P14 (PAN-6050) merged.",
      "rationale": "Rank kept; dropped PAN-6050 from dependsOn because P14 merged (PR #6311), so this follow-up is now unblocked.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6280",
      "rank": 493,
      "size": "XS",
      "importance": "low",
      "score": 30,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "browser-host",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Verify a physical USB FIDO key completes passkey flows in server Chromium; needs real hardware, so operator-run. P10 merged.",
      "rationale": "Rank unchanged; dropped PAN-6046 (Browser P10) from dependsOn because it merged and closed, so this check can run now.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2358",
      "rank": 494,
      "size": "M",
      "importance": "high",
      "score": 67,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "PAN-2145 follow-up: restore PAN-1535 hardening in transformMessageForHarness (rewritten during conversations.ts decomposition)",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2193",
      "rank": 495,
      "size": "S",
      "importance": "high",
      "score": 66,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "conversation-runtime",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "project-home",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Held issues (objection/parked/vetoed/needs-handoff) are invisible in the Command Deck tree",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1984",
      "rank": 496,
      "size": "XS",
      "importance": "high",
      "score": 66,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "Migrate or delete the 18 dead panopticon.db modules referenced by ~30 test files (#1983 follow-up)",
      "rationale": "Re-derived cross-reference this pass: the body opens 'Follow-up to #1983' and says #1983's code already landed, so it is narrative history, not a blocker - recorded as an informs edge, not dependsOn. Rank unchanged.",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-1913",
      "rank": 497,
      "size": "XS",
      "importance": "high",
      "score": 66,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "Project description: show on click, edit in dashboard, mirror into the project layer (and document what's in .pan and ~/.panopticon)",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6227",
      "rank": 498,
      "size": "M",
      "importance": "medium",
      "score": 48,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [
        {
          "zone": "bots",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Tracking log for bot-connection snags; its own fixes moved to PAN-6236 and PAN-6230, so nothing is left to implement here.",
      "rationale": "Rank unchanged: the new comment adds a merge-train visibility snag (pan show omits cooldown and mergeAt), but this remains a tracking log with no work of its own.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-955",
      "rank": 499,
      "size": "S",
      "importance": "high",
      "score": 66,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "workspace-docker",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Workspace devcontainer template versioning + re-render on demand",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-807",
      "rank": 500,
      "size": "L",
      "importance": "high",
      "score": 66,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "Epic C: Workspace state sanity on spawn",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-471",
      "rank": 501,
      "size": "M",
      "importance": "high",
      "score": 65,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "connect-integrations",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "costs",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Cost reconciler: auto-trigger on agent lifecycle events with debounce",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2717",
      "rank": 502,
      "size": "S",
      "importance": "medium",
      "score": 62,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "conversation permission waits missing from Awareness; strengthen alert pulse",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3701",
      "rank": 503,
      "size": "L",
      "importance": "high",
      "score": 62,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "Four separate first-party LLM client stacks; consolidate onto effect/unstable/ai LanguageModel + ExecutionPlan. PRD written.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2563",
      "rank": 504,
      "size": "S",
      "importance": "medium",
      "score": 60,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "desktop-app",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "setup-onboarding",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "workspace-docker",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "npm-flavor desktop (npx @overdeck/desktop) lacks node_modules for the server's externalized deps",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-7141",
      "rank": 505,
      "size": "M",
      "importance": "medium",
      "score": 56,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "desktop-app",
          "source": "ai-inferred",
          "confidence": 0.9
        }
      ],
      "why": "Desktop app started by npx or npm -g runs from files a later install replaces, so lazy imports fail; PAN-7119's copy is the pattern.",
      "rationale": "New this pass: placed next to PAN-2563, the other npm-flavor desktop defect. It was read from the code and not reproduced, installed builds are not affected, and PAN-7119 already gives a clear error. PAN-7119 is a pattern to copy, not a hard dependency.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8392",
      "rank": 506,
      "size": "S",
      "importance": "medium",
      "score": 54,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "desktop-app",
          "source": "ai-inferred",
          "confidence": 0.7
        }
      ],
      "why": "With a folder called dist in its path, the desktop app cannot find its worker scripts, so database reads fail. /Applications is fine.",
      "rationale": "New issue, placed with the other desktop faults that depend on where the app is installed. Normal installs are not affected, but the Mac start check of PAN-8390 runs against a dashboard whose database reads fail.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6597",
      "rank": 507,
      "size": "S",
      "importance": "medium",
      "score": 58,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "okf-knowledge",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "skills",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Every /okf command and pan knowledge fail when the first python3 lacks PyYAML; pan install must supply it and pan doctor report it.",
      "rationale": "Rank is unchanged: PAN-6596 merged okf v0.2.0, so every okf command now starts with okf.py and fails at its first step when the first python3 lacks PyYAML; it stays with the other mid-tier setup bugs, ahead of the OKF integration work (PAN-4409).",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5867",
      "rank": 508,
      "size": "S",
      "importance": "medium",
      "score": 54,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "conversation-list",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Palette: return conversationsTotal and show a 'Show N more conversations' row when more than 15 match.",
      "rationale": "Rank held. PAN-8039 rebuilt the same search window and has merged, so this row can be added to the new one.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5866",
      "rank": 509,
      "size": "M",
      "importance": "medium",
      "score": 52,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "Record the sender of each delivered message so conversation search ranks operator words above agent reports.",
      "rationale": "Its blocker PAN-5850 (prompt tagging in conversation search) closed as completed, so the dependency is dropped and the issue is now workable at its existing rank.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4303",
      "rank": 510,
      "size": "S",
      "importance": "medium",
      "score": 58,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [
        {
          "zone": "codex-runtime",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Steer busy Codex app-server turns via turn/steer; verify first whether turn/start already steers. Needs PAN-4292's steerKind.",
      "rationale": "New issue split from in-pipeline PAN-4292; it cannot start until PAN-4292 adds HarnessBehavior.steerKind, and its first step is an open verification question, so it sits in the free rank 374 slot among comparable medium conversation-delivery fixes.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2501",
      "rank": 511,
      "size": "S",
      "importance": "medium",
      "score": 59,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "deleteResourceVenvEffect's HttpRouter.schemaParams call fails typecheck under the root tsconfig (masked by src/dashboard/** exclusion)",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2492",
      "rank": 512,
      "size": "S",
      "importance": "medium",
      "score": 59,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [
        {
          "zone": "github-api",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "pane-detected waits (rate-limit/session-resume) surface as 'needs you' but cannot be answered from the dashboard",
      "rationale": "Condition changed: PAN-3113, PAN-3234 and PAN-3235 were filed since the last pass and cover the same ground concretely — pane-choice detection, health wiring, and an answerable decision card. This issue is likely subsumed; re-scope it to whatever those three do not cover, or close it as superseded. Rank preserved.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6030",
      "rank": 513,
      "size": "S",
      "importance": "medium",
      "score": 52,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "costs",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Costs page shows a 'null' issue row with $14,821; fold string-null cost rows into unattributed and fix the writer. Clear ACs.",
      "rationale": "New bug with clear acceptance criteria; a visible cost-attribution error but self-contained, so it ranks with other medium cost-accuracy work beside PAN-5865.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5865",
      "rank": 514,
      "size": "M",
      "importance": "medium",
      "score": 50,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "ci-workflows",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "costs",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Add a calibrated traced-cost assertion beside Linux pid-net so budget 50 still catches slow leaks; confirm Herdr churn first.",
      "rationale": "Rank unchanged: dependency PAN-5836 (flaky main CI budgets) closed and is dropped; it restores CI smoke sensitivity lost when the Linux budget rose to 50.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2454",
      "rank": 515,
      "size": "S",
      "importance": "medium",
      "score": 59,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "ratchet audit fails per-commit on push ranges whose NET baseline delta is zero",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2428",
      "rank": 516,
      "size": "XS",
      "importance": "medium",
      "score": 58,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "workspace-docker",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "MYN workspace Traefik routing broken post-rebrand",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4250",
      "rank": 517,
      "size": "XS",
      "importance": "medium",
      "score": 58,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "model-catalog",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Stale dated CONVERSATION_TITLE_MODEL literal throws UnknownModelError when titleModel config is unset; one-line fix plus audit",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2287",
      "rank": 518,
      "size": "S",
      "importance": "medium",
      "score": 58,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "terminal-delivery",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "every supervisor.log line written twice",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-5372",
      "rank": 519,
      "size": "XS",
      "importance": "medium",
      "score": 58,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "stage-dock",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "First split in a Stage deck remounts the open pane, silently dropping an unsaved editor draft; fix with a stable key per paneId.",
      "rationale": "New issue: small, well-located data-loss bug in PaneLayoutView, ranked with the other medium XS correctness fixes in the free rank-392 slot.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3661",
      "rank": 520,
      "size": "XS",
      "importance": "medium",
      "score": 58,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "composer-chat",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "review-pipeline",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Secure review-mode dispatch dropped the HTTP-200 semantic-rejection surface; two frontend tests fail locally while CI stays green.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3288",
      "rank": 521,
      "size": "XS",
      "importance": "medium",
      "score": 58,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "workspace-docker",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Dev-checkout preflight: after a git pull that adds a dep, the CLI dies with ERR_MODULE_NOT_FOUND instead of saying 'run bun install'.",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-3164",
      "rank": 522,
      "size": "XS",
      "importance": "medium",
      "score": 58,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "reload-deploy",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "workspace-docker",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "probeUatStack reports readiness from container count, so the UI offers 'Open UAT frontend' while the API is still resolving Maven deps.",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-5436",
      "rank": 523,
      "size": "L",
      "importance": "medium",
      "score": 48,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "composer-chat",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "React Compiler burn-down for components/chat: 44 skips in 30 files, then drop 163 manual memo sites. PAN-4561 has merged.",
      "rationale": "PAN-4561 merged on 2026-11-16, so the blocking dependency is gone; rank unchanged because PAN-5435 (shared hooks) should land first.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5438",
      "rank": 524,
      "size": "L",
      "importance": "medium",
      "score": 48,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "left-column",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "project-home",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "stage-dock",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "React Compiler burn-down for Command Deck, Stage, frame, dock: 56 skips, 237 memo sites. PAN-4561 has merged.",
      "rationale": "PAN-4561 merged on 2026-11-16, so the blocking dependency is gone; rank unchanged because PAN-5435 (shared hooks) should land first.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5366",
      "rank": 525,
      "size": "M",
      "importance": "medium",
      "score": 52,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "composer-chat",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "memory",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Conversation page cannot show whether per-turn memory injection reaches it; add a state route and a status-line part.",
      "rationale": "Its dependency PAN-5359 merged, so it is now unblocked; rank is unchanged.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5792",
      "rank": 526,
      "size": "XS",
      "importance": "high",
      "score": 45,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "gitlab-forge",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Fix on main (bc733bb0b83, 31552d1bdc1); left open until a held-for-UAT GitLab MR is seen staying ready past the gate TTL.",
      "rationale": "Both fix commits landed on main and the issue stays open only for a live soak check, so it drops from rank 15 to the fixed-on-main tier; importance stays high because of the substrate-improvement label.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3829",
      "rank": 527,
      "size": "L",
      "importance": "medium",
      "score": 58,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "agent-hooks",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Managed Claude launch home: overlay hooks/settings/plugins/auth without touching native ~/.claude (draft at handoff/20260909/main)",
      "rationale": "New this run: medium/58 — Managed Claude launch home: overlay hooks/settings/plugins/auth without touching native ~/.claude (draft at handoff/20260909/main).",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2280",
      "rank": 528,
      "size": "M",
      "importance": "medium",
      "score": 57,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "agent-liveness",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "conversation-runtime",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Resumed conversations wedge without writing transcripts when dashboard is black-holed",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2197",
      "rank": 529,
      "size": "S",
      "importance": "medium",
      "score": 57,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "agent-isolation",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "codex-runtime",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "github-api",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "work agents skip \u0060pan done\u0060 (manual push instead)",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2069",
      "rank": 530,
      "size": "XS",
      "importance": "medium",
      "score": 57,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "agent-hooks",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "review-pipeline",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "caveman: follow-up gaps",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5921",
      "rank": 531,
      "size": "M",
      "importance": "medium",
      "score": 50,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "resources-page",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Resources Disk: Remove workspace of a closed issue via the action door, refusing dirty, unpushed, nested or polyrepo worktrees.",
      "rationale": "Blocker PAN-5846 merged 2026-12-03; now startable but still a routine Resources feature, so its rank holds.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4208",
      "rank": 532,
      "size": "M",
      "importance": "medium",
      "score": 58,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "#4205 follow-ups: Effect-free config read for telemetry to hit <100ms pan --version; CI import test for lazy command targets",
      "rationale": "New issue (2026-09-25), filed from the #4205 review. #4205 cut pan --version from 560 to 180 ms but missed the PAN-4195 target of under 100 ms; item 1 closes that gap by keeping effect out of the telemetry config read. Item 2 adds CI coverage that lazy loading removed, so a broken import in tell/start/done fails CI instead of at run time. Scope is concrete with three numbered tasks, so condition is ok; placed just below PAN-4195 in a free slot among score-58 medium work.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1846",
      "rank": 533,
      "size": "S",
      "importance": "medium",
      "score": 57,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [
        {
          "zone": "agent-liveness",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "unbounded log growth",
      "rationale": "Triage: deacon-lite's 5 routines produce far less log volume than the 40-routine loop; verify growth/rotation is still a live concern. Rank held.",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-1830",
      "rank": 534,
      "size": "S",
      "importance": "medium",
      "score": 57,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "github-api",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "review-pipeline",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Reviewer stuck on gpt-5.5 rate-limit modal blocks REVIEWER_READY",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1816",
      "rank": 535,
      "size": "S",
      "importance": "medium",
      "score": 56,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "review-pipeline",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Scratch/UAT-lifecycle issues (PAN-18031) enter the real pipeline: kanban, review convoys, agent registry",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1795",
      "rank": 536,
      "size": "S",
      "importance": "medium",
      "score": 56,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "reload-deploy",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "xbrief-planning",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Codebase map bootstrapped in planning worktree is never promoted to main",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1755",
      "rank": 537,
      "size": "S",
      "importance": "medium",
      "score": 56,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "reload-deploy",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "uat stuck-assembly cap (30m) kills slow-but-alive assemblies and leaves orphaned conflict agents racing the next generation",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3516",
      "rank": 538,
      "size": "XS",
      "importance": "medium",
      "score": 56,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "conversation-runtime",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "flywheel",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "skills",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Repo .claude/skills holds stale duplicates of pan-handoff, pan-flywheel and okf, so overdeck-dev sessions load outdated skill text.",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-3016",
      "rank": 539,
      "size": "M",
      "importance": "medium",
      "score": 56,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "anywhere-account",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Operator ask: every view should be URL-addressable; cockpit tabs, stage panes and several drawers are still local state.",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-5919",
      "rank": 540,
      "size": "XS",
      "importance": "medium",
      "score": 48,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "backlog-sequencer",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "order-books",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Backlog page order-book membership reads a promotedIssues Set that only grows; derive it from /api/orders data.",
      "rationale": "Rank unchanged. A small frontend bug CodeRabbit found on PR #5890 (PAN-5882), which merged on 2026-12-03; rows keep showing order-book membership after the book completes. The fix is mechanical and self-contained.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5862",
      "rank": 541,
      "size": "M",
      "importance": "medium",
      "score": 45,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "Stamp started_by on the remaining conversation creation doors and make startOrigin required. PAN-5849 merged; unblocked.",
      "rationale": "Its only dependency, PAN-5849, merged on 2026-12-03, so it is now startable and takes the slot PAN-5849 left.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3890",
      "rank": 542,
      "size": "S",
      "importance": "medium",
      "score": 56,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "acp-harness",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "github-api",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "opencode provider stream errors (rate limit) are invisible in the feed and never retried; first message dies silently",
      "rationale": "New this run: medium/56 — opencode provider stream errors (rate limit) are invisible in the feed and never retried; first message dies silently.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1673",
      "rank": 543,
      "size": "S",
      "importance": "medium",
      "score": 55,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "codex-runtime",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Regression: pi + gpt-5.5 fails with 'No API key for provider: openai-codex' (worked previously)",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5227",
      "rank": 544,
      "size": "S",
      "importance": "medium",
      "score": 58,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "github-api",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "post-merge-closeout",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Closed-issue reaper re-checks every issue's state every 60 s, spending ~25% of the GitHub App REST bucket while idle.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5439",
      "rank": 545,
      "size": "L",
      "importance": "medium",
      "score": 46,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "React Compiler burn-down for explorer, God View, conversations, workspace, project: 40 skips, 132 memo sites.",
      "rationale": "PAN-4561 merged on 2026-11-16, so the blocking dependency is gone; rank unchanged because PAN-5435 (shared hooks) should land first.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1669",
      "rank": 546,
      "size": "S",
      "importance": "medium",
      "score": 55,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "reload-deploy",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "restart-with-model doesn't emit a live event",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1627",
      "rank": 547,
      "size": "M",
      "importance": "medium",
      "score": 55,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "agent-hooks",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "agent-liveness",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Substrate: Claude Code's native .claude/** settings-edit protection wedges in-scope work agents (un-overridable by PreToolUse auto-appr…",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1624",
      "rank": 548,
      "size": "S",
      "importance": "medium",
      "score": 55,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "conversation-runtime",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "pan handoff --author external: authored doc is socket_write-ten but never submitted",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3901",
      "rank": 549,
      "size": "S",
      "importance": "medium",
      "score": 55,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "verification-gates",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "test-skip gate has no audited exemption for opt-in live suites (skipIf on env/binary); allowlist row with justification",
      "rationale": "New this run: medium/55 — test-skip gate has no audited exemption for opt-in live suites (skipIf on env/binary); allowlist row with justification.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5437",
      "rank": 550,
      "size": "M",
      "importance": "medium",
      "score": 44,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "React Compiler burn-down for components/Settings: 60 skips in 31 files, 27 memo sites. PAN-4561 has merged.",
      "rationale": "PAN-4561 merged on 2026-11-16, so the blocking dependency is gone; rank unchanged because PAN-5435 (shared hooks) should land first.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3862",
      "rank": 551,
      "size": "L",
      "importance": "medium",
      "score": 55,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [
        {
          "zone": "terminal-delivery",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "/agents-v2 machine session explorer over Herdr + all tmux servers; local first, remote via the PAN-3762 environment model",
      "rationale": "Triage: verify whether /agents-v2 was built during the terminal-backend work or remains open. Rank held.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1572",
      "rank": 552,
      "size": "M",
      "importance": "medium",
      "score": 54,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [],
      "why": "Settings permission-mode can desync from the resolved mode; body cites the removed DSP flag and a renamed symbol — rewrite first",
      "rationale": "Rank, size, score and importance unchanged; only the condition moves. The 2026-09-24 touch is metadata (no new comment, no body edit), but verifying the prior pass's claim showed it was wrong: \u0060resolvePermissionModeSync\u0060 does not exist and no code emits \u0060--dangerously-skip-permissions\u0060 any more — every remaining hit in src/ is a comment or a docstring. The hazard the issue describes is still live in renamed form: \u0060config.claude.permissionMode\u0060 still defaults to 'bypass' (settings-api.ts:793) and \u0060getClaudePermissionFlags\u0060 (claude-permissions.ts:79) still emits \u0060--permission-mode bypassPermissions\u0060 for it, so Settings can still disagree with the resolved mode and all three asks stand. The body needs a rewrite to the current flag and symbol names before anyone works it, which is what needs-refinement records.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4627",
      "rank": 553,
      "size": "S",
      "importance": "medium",
      "score": 55,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "Homebrew Claude Code installs get a copy-only upgrade banner; make the brew plan runnable and auto-upgrade outdated runnable installs.",
      "rationale": "New issue: a convenience fix for the PAN-4359 upgrade banner on Homebrew installs plus automatic upgrades; useful but not blocking, so it sits with medium-tier dashboard polish next to PAN-4360.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1571",
      "rank": 554,
      "size": "S",
      "importance": "medium",
      "score": 54,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "conversation-runtime",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "terminal-delivery",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Large multi-line pastes (handoff docs) land unsubmitted",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1565",
      "rank": 555,
      "size": "S",
      "importance": "medium",
      "score": 54,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "Defensive mitigation: auto-recover conversations poisoned by Claude Code thinking-block resume 400 (upstream #63147)",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5312",
      "rank": 556,
      "size": "S",
      "importance": "medium",
      "score": 54,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "verification-gates",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Quality-gate admission: a head that can never fit alone serializes every gate behind it.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5982",
      "rank": 557,
      "size": "S",
      "importance": "medium",
      "score": 52,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "remote-fly",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Fly remote start dies on a transient exec 408 during machine setup: no step label, no retry, no progress in the spawn log.",
      "rationale": "New bug: one retry of a Fly exec 408 and step labels would have saved the PAN-5960 remote start; placed with the remote-execution work.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5241",
      "rank": 558,
      "size": "L",
      "importance": "medium",
      "score": 54,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "remote-fly",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Spill work agents to linked machines, then Fly, when this machine is full, up to operator caps.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1449",
      "rank": 559,
      "size": "S",
      "importance": "medium",
      "score": 54,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "memory",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Memory extraction still failing; the live symptom PAN-4370 closed and PAN-4374 adds a working provider; layout half remains",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5562",
      "rank": 560,
      "size": "M",
      "importance": "medium",
      "score": 52,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "costs",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "pan cost today/week/month/report read dead per-day files and print $0; budgets never accrue; Costs page Event Count wrong.",
      "rationale": "New bug found while planning the costs docs (PAN-5475): four concrete defects with code paths and expected fixes; banded with medium dashboard fixes.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5576",
      "rank": 561,
      "size": "S",
      "importance": "medium",
      "score": 52,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "tts-voice",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Moonshine, the default dictation provider, has no sidecar on npm installs; pan install builds only in a source checkout.",
      "rationale": "New: default composer dictation fails for every npm install user, so it ranks with the other npm-install breakages.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5264",
      "rank": 562,
      "size": "M",
      "importance": "medium",
      "score": 50,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "github-api",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Attribute the app-rest GitHub caller (1,422 untraced App REST calls/hour), then cut the largest path.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5440",
      "rank": 563,
      "size": "L",
      "importance": "medium",
      "score": 44,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "xbrief-viewer",
          "source": "ai-inferred",
          "confidence": 0.4
        }
      ],
      "why": "React Compiler burn-down for all remaining components: 78 skips in 42 files, 288 memo sites. Largest group; do last.",
      "rationale": "PAN-4561 merged on 2026-11-16 (adding Modal.tsx to this group's baseline); unblocked but stays last of the burn-down groups by design.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3616",
      "rank": 564,
      "size": "S",
      "importance": "medium",
      "score": 54,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [
        {
          "zone": "reload-deploy",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "top-bar",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Planned restarts show an alarming banner. Merged PAN-8411 now sends a restart notice; check what is left, then close.",
      "rationale": "Rank held. PAN-8411 has merged and covers the same complaint, a planned restart that looks like a failure, so this issue is probably a duplicate. Not checked in the code.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5556",
      "rank": 565,
      "size": "M",
      "importance": "medium",
      "score": 48,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "desktop-app",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Desktop app tray status, six notification switches, Open Workspace menu and Linux launch-at-login are dead controls; fix or hide.",
      "rationale": "New bug found while planning PAN-5473; four dead desktop controls, banded beside the desktop-app docs work.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5322",
      "rank": 566,
      "size": "S",
      "importance": "medium",
      "score": 48,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "project-home",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "CodeRabbit follow-up on PR #5319: unguarded identifier.toUpperCase(), modal focus, needs-you rows that open nothing.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-7874",
      "rank": 567,
      "size": "S",
      "importance": "low",
      "score": 34,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "tts-voice",
          "source": "ai-inferred",
          "confidence": 0.7
        }
      ],
      "why": "4 CodeRabbit findings on the voice trial scripts (PR #7870); 3 Major, one a run that may not stop at its deadline.",
      "rationale": "New issue. It concerns trial scripts only, but settle the deadline finding before the trial runs of PAN-7859.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5317",
      "rank": 568,
      "size": "S",
      "importance": "medium",
      "score": 48,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "codex-runtime",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "CodeRabbit follow-up on PR #5127: route live Codex app-server sends correctly; no replayable mail for keyed sends.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5988",
      "rank": 569,
      "size": "XS",
      "importance": "medium",
      "score": 48,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "4 Minor CodeRabbit findings on merged PAN-5974 PR #5984: 2 watchdog.ts (overlap PAN-5987 item 2), 2 docs wording.",
      "rationale": "New CodeRabbit follow-up; its two watchdog.ts findings overlap PAN-5987 and are best fixed in the same change.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6166",
      "rank": 570,
      "size": "XS",
      "importance": "medium",
      "score": 46,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "pipeline-state",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "2 Minor CodeRabbit findings on merged PAN-6144 PR #6163: plan-run name mismatch, journal read failure hiding turn-end item.",
      "rationale": "New CodeRabbit follow-up on the merged false Needs-you fix; both findings can still mis-report planner turn-end state, so it ranks beside comparable minor follow-ups.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6216",
      "rank": 571,
      "size": "XS",
      "importance": "medium",
      "score": 46,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "2 Minor CodeRabbit findings on merged PAN-6212 reconciler fix: eventsImported undercount, oversized unterminated last line unreported.",
      "rationale": "New auto-filed CodeRabbit follow-up on the merged cost reconciler fix; two Minor reporting gaps, ranked beside comparable minor follow-ups such as PAN-6166.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-7098",
      "rank": 572,
      "size": "XS",
      "importance": "medium",
      "score": 45,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "ci-workflows",
          "source": "ai-inferred",
          "confidence": 0.6
        }
      ],
      "why": "2 Minor CodeRabbit findings on merged PAN-7089 PR #7095: mixed stdout/stderr in retry classification, guard misses bun options.",
      "rationale": "New this pass: two Minor findings on the merged CI install-retry script, ranked with the other two-finding Minor follow-ups.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-7126",
      "rank": 573,
      "size": "XS",
      "importance": "medium",
      "score": 45,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "3 Minor CodeRabbit findings on merged PAN-7061 PR #7120: Enter key on the board column button, drag wording in docs, a scroll test.",
      "rationale": "New this pass: three Minor findings on the merged Work board width change, ranked with the other Minor-only follow-ups such as PAN-7098.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8506",
      "rank": 574,
      "size": "XS",
      "importance": "medium",
      "score": 47,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "1 Minor CodeRabbit finding on merged PAN-8501 PR #8502: a possible gap in hiding secrets in message text.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-7260",
      "rank": 575,
      "size": "S",
      "importance": "medium",
      "score": 47,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "backlog-sequencer",
          "source": "ai-inferred",
          "confidence": 0.8
        },
        {
          "zone": "project-home",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "6 Minor CodeRabbit findings on merged PAN-7251: planning rows can drop off Home, and the Backlog page can hide a failed scan.",
      "rationale": "New follow-up, placed just above the other Minor-only CodeRabbit follow-ups because one finding says the Home pipeline drops planning rows. All six are advisory; each needs a fix or a reason. The parent is on main, so nothing holds it back.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-7725",
      "rank": 576,
      "size": "S",
      "importance": "medium",
      "score": 46,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "browser-host",
          "source": "ai-inferred",
          "confidence": 0.8
        }
      ],
      "why": "6 Minor CodeRabbit findings on merged PAN-7711 PR #7722: a tab can be closed without a fresh look at whether it is in use.",
      "rationale": "New follow-up with Minor findings only, so it ranks with the other follow-ups of that kind.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8275",
      "rank": 577,
      "size": "XS",
      "importance": "medium",
      "score": 45,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "issue-view",
          "source": "ai-inferred",
          "confidence": 0.9
        }
      ],
      "why": "3 Minor CodeRabbit findings on merged PAN-8265 PR #8271: focus lost on the close button, layout flips at 360 px, clipped text.",
      "rationale": "New issue, placed with the other follow-ups that hold only Minor findings. All three concern the issue view.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-7741",
      "rank": 578,
      "size": "S",
      "importance": "medium",
      "score": 46,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "github-api",
          "source": "ai-inferred",
          "confidence": 0.7
        },
        {
          "zone": "project-home",
          "source": "ai-inferred",
          "confidence": 0.6
        }
      ],
      "why": "6 Minor CodeRabbit findings on merged PAN-7686 PR #7731: repository stars can be lost or listed under an old owner; two doc fixes.",
      "rationale": "New follow-up with Minor findings only, so it ranks with the other follow-ups of that kind.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8414",
      "rank": 579,
      "size": "S",
      "importance": "medium",
      "score": 46,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "ci-workflows",
          "source": "ai-inferred",
          "confidence": 0.4
        },
        {
          "zone": "setup-onboarding",
          "source": "ai-inferred",
          "confidence": 0.8
        }
      ],
      "why": "5 Minor CodeRabbit findings on merged PAN-8321 PR #8333: the Google row can vanish, Set up can stay after the install.",
      "rationale": "New follow-up, placed with the other Minor-only follow-ups, at their upper end because three findings are on the first-hour path for a Google account. PAN-8322 changes the same area.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8419",
      "rank": 580,
      "size": "S",
      "importance": "medium",
      "score": 46,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "reload-deploy",
          "source": "ai-inferred",
          "confidence": 0.7
        },
        {
          "zone": "top-bar",
          "source": "ai-inferred",
          "confidence": 0.4
        }
      ],
      "why": "3 Minor CodeRabbit findings on merged PAN-8411 PR #8417: the notice can end early, a hung Deacon can outlive a shutdown.",
      "rationale": "New follow-up, placed with the other Minor-only follow-ups. Check the Deacon finding first: a Deacon that outlives the server could keep the next dashboard from starting its own.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8146",
      "rank": 581,
      "size": "XS",
      "importance": "medium",
      "score": 45,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "issue-view",
          "source": "ai-inferred",
          "confidence": 0.4
        }
      ],
      "why": "2 Minor CodeRabbit findings on merged PAN-8088 PR #8094: issue IDs compared with case, and one doc line.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8295",
      "rank": 582,
      "size": "XS",
      "importance": "medium",
      "score": 45,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "issue-view",
          "source": "ai-inferred",
          "confidence": 0.6
        }
      ],
      "why": "1 Minor CodeRabbit finding on merged PAN-8036 PR #8289: the merge rule disappears after a write without a pull request.",
      "rationale": "New issue, placed with the other small CodeRabbit follow-ups.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8341",
      "rank": 583,
      "size": "XS",
      "importance": "medium",
      "score": 45,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "issue-view",
          "source": "ai-inferred",
          "confidence": 0.9
        }
      ],
      "why": "1 Minor CodeRabbit finding on merged PAN-8092 PR #8328: Recover agent can show for a live agent.",
      "rationale": "New issue, placed with the other follow-ups that hold only Minor findings.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8294",
      "rank": 584,
      "size": "XS",
      "importance": "medium",
      "score": 45,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "1 Minor CodeRabbit finding on merged PAN-8290 PR #8293: an older shared page status can replace the current one.",
      "rationale": "New issue, placed with the other small CodeRabbit follow-ups. It is a rest of the order fault that PAN-8290 repaired.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8366",
      "rank": 585,
      "size": "XS",
      "importance": "medium",
      "score": 45,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "costs",
          "source": "ai-inferred",
          "confidence": 0.8
        }
      ],
      "why": "1 Minor CodeRabbit finding on merged PAN-4544 PR #8363: the cost cursor can stop at rows with the same time.",
      "rationale": "New issue, placed with the other follow-ups that have only Minor findings. PAN-7211 is about the same cursor.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8551",
      "rank": 586,
      "size": "XS",
      "importance": "medium",
      "score": 44,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "approval-gate",
          "source": "ai-inferred",
          "confidence": 0.4
        }
      ],
      "why": "1 Minor CodeRabbit finding on merged PAN-8545 PR #8547: parse a composed answer against the question that was asked.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8518",
      "rank": 587,
      "size": "XS",
      "importance": "medium",
      "score": 45,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "connect-integrations",
          "source": "ai-inferred",
          "confidence": 0.7
        }
      ],
      "why": "2 Minor CodeRabbit findings on merged PAN-8503 PR #8510: a reminder for a settled message, a late no-answer line.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8394",
      "rank": 588,
      "size": "XS",
      "importance": "medium",
      "score": 44,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "desktop-app",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "2 Minor CodeRabbit findings on merged PAN-8390 PR #8391: old screenshots stay, and early startup output is missing from app.log.",
      "rationale": "New issue, placed with the other small follow-ups that hold only Minor findings.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8399",
      "rank": 589,
      "size": "S",
      "importance": "medium",
      "score": 45,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "bots",
          "source": "ai-inferred",
          "confidence": 0.8
        },
        {
          "zone": "connect-integrations",
          "source": "ai-inferred",
          "confidence": 0.4
        }
      ],
      "why": "4 Minor CodeRabbit findings on merged PAN-8194 PR #8397: rejected uploads are dropped silently, a failed stop loses the request.",
      "rationale": "New issue, placed with the other small follow-ups that hold only Minor findings.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-7550",
      "rank": 590,
      "size": "XS",
      "importance": "low",
      "score": 44,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "github-api",
          "source": "ai-inferred",
          "confidence": 0.3
        }
      ],
      "why": "2 Minor CodeRabbit findings on merged PAN-7548 PR #7549: stale project of a folder that returns, and a gap in one test.",
      "rationale": "New follow-up, placed with the other Minor-only follow-ups. On main the project of a folder is kept until projects.yaml changes, so a folder that comes back can keep an old answer; that is rare.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-7486",
      "rank": 591,
      "size": "XS",
      "importance": "medium",
      "score": 48,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "memory",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "3 CodeRabbit findings on merged PAN-7461 PR #7472; the Major one: a failed rewrite of the memory hook script stops pan sync.",
      "rationale": "New follow-up, placed at the head of the small CodeRabbit follow-ups because one finding is Major and confirmed on main: repairWorkspaceMemoryHooks awaits the script install without a guard, and pan sync does not catch it.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8138",
      "rank": 592,
      "size": "S",
      "importance": "medium",
      "score": 44,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "Memory docs promise capture for every session; only some harnesses and roles have it.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8140",
      "rank": 593,
      "size": "XS",
      "importance": "medium",
      "score": 44,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "The Knowledge page says agents see all active facts at launch; a part is left out for lack of room.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8123",
      "rank": 594,
      "size": "XS",
      "importance": "low",
      "score": 42,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "memory",
          "source": "ai-inferred",
          "confidence": 0.6
        }
      ],
      "why": "Memory hints from workspaces without an issue show the text \"null\" as issue.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8141",
      "rank": 595,
      "size": "XS",
      "importance": "low",
      "score": 38,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "The setting for the memory sidebar refresh interval does nothing. Connect it or remove it.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-7468",
      "rank": 596,
      "size": "XS",
      "importance": "medium",
      "score": 46,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "post-merge-closeout",
          "source": "ai-inferred",
          "confidence": 0.6
        }
      ],
      "why": "2 Minor CodeRabbit findings on merged PAN-7452 PR #7456: old close-out outlooks survive a Deacon exit; a failed read asks for a person.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-7237",
      "rank": 597,
      "size": "S",
      "importance": "medium",
      "score": 46,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "3 minor findings on the PAN-7177 pull request: container stats and Needs-you can show old state for a few seconds.",
      "rationale": "New follow-up, placed with the other small CodeRabbit follow-ups: all three findings are minor and advisory, and the stale state clears by itself within seconds.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-7147",
      "rank": 598,
      "size": "XS",
      "importance": "medium",
      "score": 45,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "conversation-list",
          "source": "ai-inferred",
          "confidence": 0.6
        }
      ],
      "why": "1 Minor CodeRabbit finding on merged PAN-7110 PR #7127: phone thread list treats an empty summary as archived-only children.",
      "rationale": "New this pass: one Minor finding on the merged phone conversation list, ranked with the other Minor-only follow-ups such as PAN-7126. The fix may be a small change or a closing reason.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6323",
      "rank": 599,
      "size": "S",
      "importance": "medium",
      "score": 46,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "7 Minor CodeRabbit findings on merged PAN-6315 PR #6322: trace coverage may read a different PRD, AC-failure text omits trailers.",
      "rationale": "New follow-up ranked with the other minor CodeRabbit leftovers: all seven findings are Minor and advisory, though two touch plan-finalize PRD lookup.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5565",
      "rank": 600,
      "size": "XS",
      "importance": "medium",
      "score": 44,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "CodeRabbit follow-up on merged PAN-5541: close only the answered request; keep seeded queries fresh in a test.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5903",
      "rank": 601,
      "size": "M",
      "importance": "medium",
      "score": 48,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "resources-page",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Resources: close one agentless pane or all idle ones via the action door; bulk close skips unknown-children panes.",
      "rationale": "Rank unchanged: dependency PAN-5845 (the Resources action door) merged as #5920 and is dropped.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5560",
      "rank": 602,
      "size": "S",
      "importance": "medium",
      "score": 46,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "pan docs reindex ignores docs.* config and, from an npm install, silently overwrites a full index with a partial corpus.",
      "rationale": "New bug found while writing PAN-5482 docs; self-contained CLI fix with clear expected behavior, banded with docs-adjacent medium work.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2976",
      "rank": 603,
      "size": "L",
      "importance": "medium",
      "score": 54,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "acp-harness",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Generalize the ACP harness to any capability-passing ACP CLI: named adapters plus a config-declared custom-agent escape hatch.",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-1444",
      "rank": 604,
      "size": "S",
      "importance": "medium",
      "score": 53,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "setup-onboarding",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Follow-up to PAN-1416: dashboard port lockfile + pan doctor multi-instance check",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5981",
      "rank": 605,
      "size": "S",
      "importance": "medium",
      "score": 46,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "costs",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "remote-fly",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "resources-page",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Resources page prices every Fly Machine 'not measured': priceFlyMachine is still a stub after PAN-5841 added the price table.",
      "rationale": "New bug: a small wiring fix that makes the paid-resources band show real Fly prices; placed beside the other Resources page paid-band items.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2469",
      "rank": 606,
      "size": "S",
      "importance": "medium",
      "score": 53,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "connect-integrations",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "review-pipeline",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "swarm-strike",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Assembly landed (mergeReadySlots + finalization); remaining: alarm when all slots merged but no review requested. Swarm dormant.",
      "rationale": "Demoted from 277 to 443: most of the assembly owner landed and pan swarm is dormant post-Cut (foreman is the default parallel path), leaving only a safety-net alarm.",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-5905",
      "rank": 607,
      "size": "S",
      "importance": "medium",
      "score": 47,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "remote-fly",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "resources-page",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Resources paid band: Stop and Destroy a Fly Machine through the existing Fly door; merge-run refusal applies.",
      "rationale": "Rank unchanged: dependency PAN-5845 (the Resources action door) merged as #5920 and is dropped.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1433",
      "rank": 608,
      "size": "S",
      "importance": "medium",
      "score": 53,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "Conversation agents can leave host main repo in abandoned git rebase state for hours",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5906",
      "rank": 609,
      "size": "L",
      "importance": "medium",
      "score": 50,
      "condition": "ok",
      "dependsOn": [
        "PAN-5903",
        "PAN-5905"
      ],
      "zones": [
        {
          "zone": "resources-page",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Resources: per-issue Release everything, merge-guarded stack actions, bulk select; also deletes duplicate Stacks and dead row list.",
      "rationale": "Moved up from 470 to 459, right after its last dependency PAN-5905: the 2026-12-03 body adds an operator-reported fix, deleting the duplicate Stacks section and the dead ungrouped container rows that repeat each issue's holdings.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1416",
      "rank": 610,
      "size": "S",
      "importance": "medium",
      "score": 53,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "Workspace-spawned dashboards must never claim the canonical dashboard port",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-5904",
      "rank": 611,
      "size": "M",
      "importance": "medium",
      "score": 46,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "resources-page",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Resources System section plus operator-confirmed Kill / Kill tree for unowned host processes, pid bound to start time.",
      "rationale": "Rank unchanged: dependency PAN-5845 (the Resources action door) merged as #5920 and is dropped.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5946",
      "rank": 612,
      "size": "M",
      "importance": "medium",
      "score": 46,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "CodeRabbit follow-up on merged PAN-5847 (PR #5944): 18 minor findings, incl. compaction dropping appends and stale refresh races.",
      "rationale": "New issue: advisory findings on the merged Resources history work; a few (compaction snapshot, overlapping refreshes) are real correctness bugs, so it ranks with other multi-finding CodeRabbit follow-ups.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5582",
      "rank": 613,
      "size": "S",
      "importance": "medium",
      "score": 45,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "anywhere-account",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "11 CodeRabbit doc findings on merged PAN-5500 PR #5581; 1 Major: push-notifications must enable token sign-in before manual Serve.",
      "rationale": "New issue: advisory CodeRabbit follow-up on Anywhere docs pages from PAN-5500; docs-only fixes, ranked beside the in-flight PAN-5500 audit that touches the same pages.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4151",
      "rank": 614,
      "size": "L",
      "importance": "medium",
      "score": 46,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [
        {
          "zone": "conversation-runtime",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "gitlab-forge",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Deferred remainder of PAN-3822/#4067: GitLab MR sync, PR page + search, handoff link copy, diffstat, link-dialog a11y, sync throttle",
      "rationale": "Its prerequisite PAN-3822 (PR-to-conversation linking) closed, so the dependency is dropped; rank holds because the deferred scope still needs refinement.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1330",
      "rank": 615,
      "size": "S",
      "importance": "medium",
      "score": 52,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "terminal-delivery",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "xbrief-planning",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "CLI cannot address planning-*/specialist-* sessions",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1173",
      "rank": 616,
      "size": "S",
      "importance": "medium",
      "score": 52,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "pan show <bare-number> derives wrong agent ID for PAN-prefixed issues",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3354",
      "rank": 617,
      "size": "XS",
      "importance": "medium",
      "score": 52,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "conversation-runtime",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "The archive write door accepts kind=main, hiding a project's singleton workspace with no unarchive affordance in the UI.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3178",
      "rank": 618,
      "size": "XL",
      "importance": "medium",
      "score": 52,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "Make worktrees and diffs first class: +/- badge, dedicated Changes surface, conversation worktrees. PRD and mockup exist.",
      "rationale": "A 2026-10-03 comment adds a requirement to diff two arbitrary refs in a local repo with no remote or PR; scope grows but impact relative to the backlog is unchanged, so rank 455 holds.",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-5571",
      "rank": 619,
      "size": "XS",
      "importance": "medium",
      "score": 50,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "conversation-runtime",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "left-column",
          "source": "ai-inferred",
          "confidence": 0.7
        },
        {
          "zone": "project-home",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Archived (N) expander never renders: list fetch omits includeArchived, so archived workspaces vanish with no UI way back.",
      "rationale": "New issue; ranked beside PAN-3354 (archive door with no unarchive path), a related small archive-visibility bug.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-7167",
      "rank": 620,
      "size": "S",
      "importance": "medium",
      "score": 46,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "left-column",
          "source": "ai-inferred",
          "confidence": 0.8
        },
        {
          "zone": "project-home",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Unknown-status tickets count as Active and can read '0 of N merged'; add an Unknown tab. PAN-7130's state is on main: unblocked.",
      "rationale": "Rank held. PAN-7130 has merged, so the Status unknown state this issue builds on is on main and nothing holds it back. It carries the four criteria cancelled on PAN-7130, and few rows are affected since PAN-7144.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3017",
      "rank": 621,
      "size": "S",
      "importance": "medium",
      "score": 52,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "reload-deploy",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "The issue-page UAT panel renders only inline actions, so restart/rebuild/stop are unreachable outside the rail's context menu.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3873",
      "rank": 622,
      "size": "M",
      "importance": "medium",
      "score": 52,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "github-api",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "GitHub event delivery: support gh webhook forward alongside smee with guided setup, settings exposure, and docs",
      "rationale": "New this run: medium/52 — GitHub event delivery: support gh webhook forward alongside smee with guided setup, settings exposure, and docs.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5346",
      "rank": 623,
      "size": "S",
      "importance": "medium",
      "score": 52,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "reload-deploy",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Auth docs misstate #overdeck_token delivery, the Origin rule and 401 troubleshooting; PAN-5344 fix has landed.",
      "rationale": "Its only dependency, PAN-5344, closed as completed, so the dependency edge is dropped; rank holds with the other medium docs-accuracy work.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1150",
      "rank": 624,
      "size": "S",
      "importance": "medium",
      "score": 51,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "model-catalog",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Settings: \"Anthropic is not configured\" warning persists in Model Routing after claude /login (Provider tab disagrees)",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1149",
      "rank": 625,
      "size": "S",
      "importance": "medium",
      "score": 51,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "model-catalog",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "v0.9.3 upgraders: stale workhorses.mid: claude-sonnet-4-7 in config.yaml keeps breaking Model Routing saves",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1129",
      "rank": 626,
      "size": "S",
      "importance": "medium",
      "score": 51,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "review-pipeline",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Review-request route pushes wrong branch name: 'feature/977' instead of 'feature/pan-977'",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1128",
      "rank": 627,
      "size": "S",
      "importance": "medium",
      "score": 51,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [
        {
          "zone": "mcp-surface",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Channels: false banner at conversation start. PAN-8474 and PAN-8520 remove Channels; close it after them.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1113",
      "rank": 628,
      "size": "S",
      "importance": "medium",
      "score": 51,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "conversation-list",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "review-pipeline",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Conversations sidebar lets you message review-specialist sessions, which derails them silently",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1068",
      "rank": 629,
      "size": "S",
      "importance": "medium",
      "score": 51,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "PAN-1048 deferred findings: security, correctness, and model validation gaps",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3938",
      "rank": 630,
      "size": "M",
      "importance": "medium",
      "score": 45,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [
        {
          "zone": "acp-harness",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "cliproxy",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Run Muse Spark under Claude Code via cliproxy — only the paid Zen model is routable; free tier is OpenCode-client gated; needs credit…",
      "rationale": "Operator decision needed on paying for Zen credit before this is worth wiring; the free model cannot be reached outside the OpenCode client.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-932",
      "rank": 631,
      "size": "S",
      "importance": "medium",
      "score": 50,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "spanning-members",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "pan done: polyrepo uncommitted changes check + existing MR handling",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-927",
      "rank": 632,
      "size": "M",
      "importance": "medium",
      "score": 50,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "workspace-docker",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Rewrite containerize route: dead code, orphan processes, no pending-op tracking",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-5497",
      "rank": 633,
      "size": "S",
      "importance": "medium",
      "score": 40,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "skills",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Follow-up: accept pack groups in pan skills add, add_skills and the Add skills dialog; PAN-5464 and PAN-5465 merged.",
      "rationale": "Unblocked: PAN-5464 (#5507) and PAN-5465 (#5509) both merged on 2026-11-17, so it can start; rank and score hold, since the merge changes readiness, not impact. Dependencies PAN-5464, PAN-5465 closed, so they are dropped from dependsOn; the rank stays because it already reflects the unblocked work.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-7373",
      "rank": 634,
      "size": "M",
      "importance": "medium",
      "score": 42,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "skills",
          "source": "ai-inferred",
          "confidence": 0.8
        }
      ],
      "why": "Add ECC (329 skills) as a known pack: small default set, rest on by module. Needs a fork and a read of its skills before pinning.",
      "rationale": "New feature, placed beside PAN-5497, the other skill pack extension. It widens the choice of skills but unblocks nothing. It needs default-on lists and modules inside one pack, which the pack format lacks today.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-7847",
      "rank": 635,
      "size": "S",
      "importance": "medium",
      "score": 40,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [
        {
          "zone": "skills",
          "source": "ai-inferred",
          "confidence": 0.8
        }
      ],
      "why": "Carry out the operator's four choices on Tailwind, Radix and TanStack skills. The answers are still open under Needs you.",
      "rationale": "Rank held; the body still lists the four answers of the operator as open. Three of the four questions recommend no pack or a short skill of our own, so little work is likely.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-7925",
      "rank": 636,
      "size": "L",
      "importance": "medium",
      "score": 40,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [],
      "why": "Ready-made recurring checks that end in findings. Held for a design: the operator wants a clickable proposal first.",
      "rationale": "New operator request, held by its own text (needs-design), so it ranks low until the proposal exists.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5894",
      "rank": 637,
      "size": "M",
      "importance": "medium",
      "score": 44,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "costs",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "remote-fly",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Show Fly compute cost on the Costs page and per-issue cost views; mockup first; PAN-5841 (compute cost API) closed.",
      "rationale": "PAN-5841 (compute cost API) closed, so this UI half is unblocked; rank stays inside the Fly cost cluster.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5895",
      "rank": 638,
      "size": "S",
      "importance": "medium",
      "score": 42,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "costs",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "remote-fly",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Find Fly machines Overdeck never started and report them as unattributed compute cost; PAN-5841 closed.",
      "rationale": "PAN-5841 (compute observer) closed, so this extension is unblocked; rank stays right behind the UI half PAN-5894.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3732",
      "rank": 639,
      "size": "S",
      "importance": "medium",
      "score": 50,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "codex-runtime",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "conversation-runtime",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Codex handoff serializes a large rollout twice (~286MB peak RSS on 50MB); serialize once or stream.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3700",
      "rank": 640,
      "size": "M",
      "importance": "medium",
      "score": 50,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "acp-harness",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "pan acp serve would let Zed and other ACP clients drive Overdeck conversations through canonical doors. PRD written.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5907",
      "rank": 641,
      "size": "M",
      "importance": "medium",
      "score": 42,
      "condition": "ok",
      "dependsOn": [
        "PAN-5897",
        "PAN-5903",
        "PAN-5904",
        "PAN-5905",
        "PAN-5906"
      ],
      "zones": [
        {
          "zone": "resources-page",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Resources Needs-attention section; each entry opens its action's confirmation. Last of the action children.",
      "rationale": "Rank unchanged: dependency PAN-5845 (the Resources action door) merged as #5920 and is dropped.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3132",
      "rank": 642,
      "size": "M",
      "importance": "medium",
      "score": 50,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "deft-sageox",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "xbrief-planning",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "xBRIEF v0.9 agentic dispatch fields are half-adopted as a behavior accident; make difficulty/filesScope/verifyCommands a contract.",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-3290",
      "rank": 643,
      "size": "XS",
      "importance": "medium",
      "score": 50,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "xbrief-planning",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "xBRIEF items can carry empty metadata.traces, so docs items sit unanchored in the requirement traceability graph.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3909",
      "rank": 644,
      "size": "M",
      "importance": "medium",
      "score": 50,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [
        {
          "zone": "agent-liveness",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "One agents read door (operator-directed); the cut deleted the agents table and made liveness.ts canonical — re-scope what remains",
      "rationale": "Triage: the agents SQLite table is gone but read-model.ts agentsById may still be a second door beside AgentsResolver; verify before treating as resolved. Rank held.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2659",
      "rank": 645,
      "size": "S",
      "importance": "medium",
      "score": 48,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "xbrief-planning",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "acquireRecordLock survives for the planning auto-start consent lock; an ownerless lock after a crash is never reclaimed.",
      "rationale": "Rank changed from 833 to 479: the rescope comment shows fs-lock.ts was not deleted and still guards auto-spawn-consent, so the crash-orphan hazard is live and the stale verdict is reversed.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3831",
      "rank": 646,
      "size": "S",
      "importance": "medium",
      "score": 50,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "model-catalog",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Model picker: gray out models whose provider has no API key or subscription login (per-provider readiness resolver)",
      "rationale": "New this run: medium/50 — Model picker: gray out models whose provider has no API key or subscription login (per-provider readiness resolver).",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-538",
      "rank": 647,
      "size": "S",
      "importance": "medium",
      "score": 49,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "reload-deploy",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "pan reload freshness guard must also verify the frontend bundle",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-1164",
      "rank": 648,
      "size": "M",
      "importance": "medium",
      "score": 48,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "Conversation diff summaries update live over WebSocket (drop 5s polling)",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-3563",
      "rank": 649,
      "size": "S",
      "importance": "medium",
      "score": 50,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [
        {
          "zone": "agent-liveness",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "pan unstick is gone; verify whether a spawned-but-never-briefed role agent can still read as running forever under liveness.ts",
      "rationale": "Triage: pan unstick is gone, but the invisible zombie role agent (prompt never delivered, state says running) is a liveness-detection gap that may persist under deacon-lite/liveness.ts. Raised from the tail to medium.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1041",
      "rank": 650,
      "size": "M",
      "importance": "medium",
      "score": 48,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "Audit and consolidate REMOTE/LOCAL gates in work-agent prompt template",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-924",
      "rank": 651,
      "size": "L",
      "importance": "medium",
      "score": 48,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [],
      "why": "Spike: evaluate GitNexus for Panopticon integration",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-4568",
      "rank": 652,
      "size": "XS",
      "importance": "medium",
      "score": 46,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "codex-runtime",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Codex sub-agent turn start shows thread: not sub: label; adoption lands one frame late. PAN-4563 replay test has landed.",
      "rationale": "Cosmetic pane mislabel of a Codex sub-agent turn start; owner turn state stays correct. Its prerequisite PAN-4563 (replay fixture and test) merged in #4576, so the dependency is cleared; rank is unchanged because the issue stays low-impact cosmetic work beside PAN-3770.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3530",
      "rank": 653,
      "size": "S",
      "importance": "medium",
      "score": 48,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "Four God View components poll on 30s timers instead of the documented /ws/rpc event contract.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3131",
      "rank": 654,
      "size": "L",
      "importance": "medium",
      "score": 48,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "xbrief-planning",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Support xBRIEF planRef sharding so a 1.1MB/227-item plan stops making every finalize failure whole-plan-fatal.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3057",
      "rank": 655,
      "size": "S",
      "importance": "medium",
      "score": 40,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [
        {
          "zone": "agent-liveness",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Compaction tracking is gone; remaining bug = GPT-5.6 context window declared twice (372K vs 150K); verify separately",
      "rationale": "Triage: Overdeck no longer tracks compaction state, so the \"invisible to every recovery path\" half no longer applies; the double-declared context window is an independent bug. Score trimmed; rank held.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3892",
      "rank": 656,
      "size": "M",
      "importance": "medium",
      "score": 48,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [
        {
          "zone": "review-pipeline",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Substrate review follow-ups deferred from PAN-3845 (minor findings, config clear-sentinel); split into workable items",
      "rationale": "New this run: medium/48 — Substrate review follow-ups deferred from PAN-3845 (minor findings, config clear-sentinel); split into workable items.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-863",
      "rank": 657,
      "size": "M",
      "importance": "medium",
      "score": 47,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "post-merge-closeout",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "One-shot sweep of stale feature branches and worktrees predating the reaper",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-817",
      "rank": 658,
      "size": "M",
      "importance": "medium",
      "score": 47,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "xbrief-planning",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Improve planning dialog layout and content fit",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-646",
      "rank": 659,
      "size": "XS",
      "importance": "medium",
      "score": 47,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [
        {
          "zone": "xbrief-planning",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Cancel no longer clears beads or a record; a Recover workflow now means reopening the tracker issue and re-planning",
      "rationale": "Triage: recover = reopen + re-plan under the derived model. Rank held.",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-532",
      "rank": 660,
      "size": "M",
      "importance": "medium",
      "score": 47,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "model-catalog",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Per-project and per-issue model overrides for pipeline roles",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-2626",
      "rank": 661,
      "size": "M",
      "importance": "medium",
      "score": 46,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "composer-chat",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "model-catalog",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "workspace-docker",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "allow composer model switching within the same model family (e.g. Sonnet → Fable)",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5231",
      "rank": 662,
      "size": "S",
      "importance": "medium",
      "score": 46,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "Explorer: retrying Send through pipeline after a partial failure creates a second issue and branch.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5575",
      "rank": 663,
      "size": "S",
      "importance": "medium",
      "score": 45,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "tts-voice",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "TTS Voice Map and Utterance Templates offer 10 event keys nothing emits; mapped voices and templates never apply.",
      "rationale": "New: inert TTS settings keys found while planning PAN-5481; ranked with the other voice bugs.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5574",
      "rank": 664,
      "size": "S",
      "importance": "medium",
      "score": 44,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "tts-voice",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Settings TTS Rate is sent to the Qwen3-TTS daemon, which ignores it; fix in the daemon or remove the control.",
      "rationale": "New: a dead TTS setting found while planning PAN-5481; ranked with the other voice bugs.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2625",
      "rank": 665,
      "size": "XS",
      "importance": "medium",
      "score": 46,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "setup-onboarding",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "auto-run /pan-new-project on project creation + setup banner, checklist, teaching empty states, and a guided demo issue",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5577",
      "rank": 666,
      "size": "S",
      "importance": "medium",
      "score": 44,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "tts-voice",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Settings Voice input device, output device and volume are saved to localStorage but nothing reads them.",
      "rationale": "New: three inert Voice settings rows found while planning PAN-5481; ranked with the other voice bugs.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2582",
      "rank": 667,
      "size": "M",
      "importance": "medium",
      "score": 46,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "lanes",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "swarm-strike",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "xbrief-planning",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "show slot assignments on the vBRIEF DAG + unify swarm/tiered terminology (Lead/Crew or Trunk/Lanes)",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-2566",
      "rank": 668,
      "size": "L",
      "importance": "medium",
      "score": 46,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "Triage list of genuine Traycer capability gaps; a container for child issues, not directly workable.",
      "rationale": "Marked as an epic this pass: the body states plainly that it tracks gaps and that each item pursued gets its own child issue, so it is a container rather than work. It has no checkbox task list, so no contains edges are asserted. Rank preserved. Planning set to skip so the container is never picked up as work.",
      "gate": "blocked",
      "planning": "skip",
      "isEpic": true
    },
    {
      "issue": "PAN-2565",
      "rank": 669,
      "size": "M",
      "importance": "medium",
      "score": 46,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "Multi-agent conversations: N agent sessions in one task surface with agent-to-agent messaging",
      "rationale": "Body updated since the last pass; no delta justified a rank change.",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-3735",
      "rank": 670,
      "size": "S",
      "importance": "medium",
      "score": 46,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "agent-isolation",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Sandboxed pan CLI reports 'dashboard down, run pan up' when the real cause is no network; sends agents down the wrong path.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3054",
      "rank": 671,
      "size": "M",
      "importance": "medium",
      "score": 46,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "costs",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Benchmark matrix, redesigned 2026-09-29 as E6 of the model-routing PRD; its medians feed PAN-4364 and PAN-4367",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2977",
      "rank": 672,
      "size": "M",
      "importance": "medium",
      "score": 46,
      "condition": "ok",
      "dependsOn": [
        "PAN-2976"
      ],
      "zones": [
        {
          "zone": "acp-harness",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "setup-onboarding",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Settings surface that detects installed ACP CLIs, renders the capability checklist, and guides login without a manual terminal.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2557",
      "rank": 673,
      "size": "M",
      "importance": "medium",
      "score": 45,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "memory",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "project-home",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "reload-deploy",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "project-level 'Restart All' context action",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3772",
      "rank": 674,
      "size": "XS",
      "importance": "medium",
      "score": 45,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "composer-chat",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Conv view renders Claude Code's synthetic 'no visible output' nudge as an operator message; should read as plumbing.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3853",
      "rank": 675,
      "size": "S",
      "importance": "medium",
      "score": 45,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [
        {
          "zone": "review-pipeline",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Review synthesizer self-declared an operator override; that override door was deleted by the cut — verify on the PR-review path",
      "rationale": "New this run: medium/45 — Review synthesizer self-declared an operator override; that override door was deleted by the cut — verify on the PR-review path.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3830",
      "rank": 676,
      "size": "S",
      "importance": "medium",
      "score": 45,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "acp-harness",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "OpenCode provider: curate picker models via Settings favorites (OpenRouter pattern) instead of listing every discovered model",
      "rationale": "New this run: medium/45 — OpenCode provider: curate picker models via Settings favorites (OpenRouter pattern) instead of listing every discovered model.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4924",
      "rank": 677,
      "size": "S",
      "importance": "medium",
      "score": 45,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "model-catalog",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "linked-machines.mdx promises switch model for running conversations; dashboard disables it. Fix docs or add the control.",
      "rationale": "New issue since the prior run: a docs-versus-UI mismatch found while filming the Anywhere video; it takes free rank 523 beside the related composer model-switching work (PAN-2626) so no other node moves.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4367",
      "rank": 678,
      "size": "M",
      "importance": "medium",
      "score": 48,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "model-catalog",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Replace inherited capability scores for Sonnet 5.5, GPT-6 Sol/Luna with measured ones; eval harness has closed",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2443",
      "rank": 679,
      "size": "M",
      "importance": "medium",
      "score": 44,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "costs",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "OpenTelemetry GenAI semconv",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-2442",
      "rank": 680,
      "size": "M",
      "importance": "medium",
      "score": 44,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "acp-harness",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "conversation-runtime",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "terminal-delivery",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Agent Client Protocol (ACP) as Overdeck's structured control plane",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-2409",
      "rank": 681,
      "size": "M",
      "importance": "medium",
      "score": 44,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "enforce the workspace boundary",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-5145",
      "rank": 682,
      "size": "S",
      "importance": "medium",
      "score": 44,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "cliproxy",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "model-catalog",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "CLIProxy oauth-model-alias hides gpt-6-sol, gpt-5.6-terra and gpt-5.6-luna by their own ids on claude-code.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5201",
      "rank": 683,
      "size": "XL",
      "importance": "medium",
      "score": 44,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "tts-voice",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Speaker-aware STT: diarizing engines (Speechmatics, AssemblyAI, Muse, Voxtral, NeMo) and one VoiceSettings contract.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2392",
      "rank": 684,
      "size": "M",
      "importance": "medium",
      "score": 44,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [
        {
          "zone": "costs",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Standing Crew survives; panel becomes a cost view from cost_events + tier-metrics; verdict/escalation columns need a new source.",
      "rationale": "Rank held; triage confirmed the tier feature is live but the verdict/escalation data sources were cut, so it still needs refinement.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2335",
      "rank": 685,
      "size": "XS",
      "importance": "medium",
      "score": 44,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "backlog-sequencer",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "review-pipeline",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "chore: review the full open backlog for junk/stale/nonsensical issues",
      "gate": "blocked",
      "planning": "skip"
    },
    {
      "issue": "PAN-3767",
      "rank": 686,
      "size": "S",
      "importance": "medium",
      "score": 44,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "model-catalog",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Model switch could hang at 'Saving…'; onError toast landed, remaining work is reproducing the hang on a healthy server.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3615",
      "rank": 687,
      "size": "S",
      "importance": "medium",
      "score": 44,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [
        {
          "zone": "tts-voice",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "TTS silent 9+ days from four stacked failures; three already fixed, only follow-ups remain — rescope to what is left.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3558",
      "rank": 688,
      "size": "S",
      "importance": "medium",
      "score": 44,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "conversation-runtime",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Subagent rail shows no model or provider, so mixed-model orchestration needs a transcript open per row to see what it is running.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3058",
      "rank": 689,
      "size": "M",
      "importance": "medium",
      "score": 44,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "Ship named crew presets that populate the whole tiered_execution block so operators don't hand-build the crew table.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2288",
      "rank": 690,
      "size": "L",
      "importance": "medium",
      "score": 43,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "reload-deploy",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "terminal-delivery",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "tmux managed-server: lossless auto-migration of dirty-founded servers + boot-time ensure call",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4366",
      "rank": 691,
      "size": "M",
      "importance": "medium",
      "score": 46,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "model-catalog",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Plan the Haiku 4.5 successor and give workhorse:cheap a consumer or drop it; gated on E4 summary-faithfulness",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5314",
      "rank": 692,
      "size": "S",
      "importance": "medium",
      "score": 42,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "cliproxy",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "CodeRabbit follow-up on PR #5313 (CLIProxy pool): body-read timeout, cache-miss coalescing, reset timestamps.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5267",
      "rank": 693,
      "size": "S",
      "importance": "medium",
      "score": 42,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "CodeRabbit follow-up on PR #5266: escalation limit and caching transient GraphQL errors as missing issues.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2004",
      "rank": 694,
      "size": "M",
      "importance": "medium",
      "score": 42,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "xbrief-planning",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Resumable Planning node: double-click a planned issue's Planning to resume the planning agent",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5896",
      "rank": 695,
      "size": "S",
      "importance": "low",
      "score": 36,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "costs",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "remote-fly",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Record Fly Sprite runtime as compute cost events; the Sprites provider (PAN-5838) has merged.",
      "rationale": "The Sprites provider PAN-5838 merged on 2026-12-03, so it is dropped from dependsOn; rank stays among the medium/low Sprites follow-ups.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5910",
      "rank": 696,
      "size": "L",
      "importance": "medium",
      "score": 40,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "remote-fly",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Run work agents on Fly Sprites (pan start --remote --machine sprites); split from PAN-5838, which has merged.",
      "rationale": "The Sprites provider PAN-5838 merged on 2026-12-03, so it is dropped from dependsOn; rank stays among the medium/low Sprites follow-ups.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5912",
      "rank": 697,
      "size": "M",
      "importance": "medium",
      "score": 38,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "remote-fly",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Dashboard and doctor surfaces for Sprites: add-Sprite dialog, machine picker option, paid band, doctor token row.",
      "rationale": "The Sprites provider PAN-5838 merged on 2026-12-03, so it is dropped from dependsOn; rank stays among the medium/low Sprites follow-ups.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1967",
      "rank": 698,
      "size": "M",
      "importance": "medium",
      "score": 41,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [
        {
          "zone": "flywheel",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Flywheel must re-validate (re-plan) pre-cutover plans before implementing them",
      "rationale": "Triage: references the earlier rename and old vBRIEFs; pan start's planning gate already re-plans stale specs — verify the concern against that flow. Rank held.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1965",
      "rank": 699,
      "size": "M",
      "importance": "medium",
      "score": 41,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "pipeline-state",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Project pipeline view: true-state buckets + lens reconciliation (pipeline as exception queue)",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1937",
      "rank": 700,
      "size": "M",
      "importance": "medium",
      "score": 41,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "costs",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "feat: data export",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1926",
      "rank": 701,
      "size": "M",
      "importance": "medium",
      "score": 41,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "swarm-strike",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "--big flag to lift strike's precision-only scope guard (operator-authorized larger strikes)",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1916",
      "rank": 702,
      "size": "M",
      "importance": "medium",
      "score": 41,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "configurable web search providers (Exa, Tavily, Brave, Perplexity)",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1854",
      "rank": 703,
      "size": "M",
      "importance": "medium",
      "score": 40,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "conversation-runtime",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Define handoff strategy for large conversations: external vs source authoring + tail-biased read",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1853",
      "rank": 704,
      "size": "M",
      "importance": "medium",
      "score": 40,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "conversation-runtime",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Surface a transcript-size warning on growing conversations (2 MB warn / 10 MB strong-nudge tiers)",
      "rationale": "Tracker entry updated since the last pass, but the scope is the same UI warning and its companion PAN-1850 is no longer open, so the rank is unchanged.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1852",
      "rank": 705,
      "size": "XS",
      "importance": "medium",
      "score": 40,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "model-catalog",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Capability-tiered work-agent model selection: difficulty→capability-floor routing from benchmark-anchored eval data",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-1844",
      "rank": 706,
      "size": "M",
      "importance": "medium",
      "score": 40,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "project-home",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Deep-linkable Command Deck: reflect selected issue/agent in the browser URL + make activity notifications link to the specific view",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5202",
      "rank": 707,
      "size": "XL",
      "importance": "medium",
      "score": 40,
      "condition": "ok",
      "dependsOn": [
        "PAN-5201"
      ],
      "zones": [
        {
          "zone": "tts-voice",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Flux: experimental live meeting page capturing open items, ticket proposals and diagrams. Depends on PAN-5201.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5141",
      "rank": 708,
      "size": "M",
      "importance": "medium",
      "score": 40,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "anywhere-account",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "reload-deploy",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "review-pipeline",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Reviewer pairing code: multi-day, reusable, restart-safe code so app store review can pair unattended.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1839",
      "rank": 709,
      "size": "M",
      "importance": "medium",
      "score": 40,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "Settings → Providers: show each provider's default harness in the collapsed row (no expand needed)",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1776",
      "rank": 710,
      "size": "M",
      "importance": "medium",
      "score": 40,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "terminal-delivery",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Hot-updatable message delivery: version-stamped supervisors + server-side delivery logic",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-4409",
      "rank": 711,
      "size": "M",
      "importance": "medium",
      "score": 44,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "okf-knowledge",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "okf v0.2.0 is vendored (PAN-6596 merged). Left: injector filters and trust tiers, --ingest/--lint/--review, conditional ensureMnemos.",
      "rationale": "Rank is unchanged: PAN-6596 merged, so the dependency is cleared and the remaining scope can start, but its impact still matches the medium feature work around it.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4410",
      "rank": 712,
      "size": "M",
      "importance": "medium",
      "score": 42,
      "condition": "needs-refinement",
      "dependsOn": [
        "PAN-4409"
      ],
      "zones": [
        {
          "zone": "okf-knowledge",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Migrate overdeck-knowledge to OKF v0.2; set code_repo before the first migrate or sync stays a no-op. Open: who pushes direct commits.",
      "rationale": "Rank is unchanged because it still follows PAN-4409; the edited comment adds that .okf/config.yml must set code_repo before the first migrate, which the listed work items do not mention, and who pushes direct-mode commits is still undecided, so it stays needs-refinement.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2978",
      "rank": 713,
      "size": "S",
      "importance": "medium",
      "score": 40,
      "condition": "ok",
      "dependsOn": [
        "PAN-2976",
        "PAN-2977"
      ],
      "zones": [
        {
          "zone": "acp-harness",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "setup-onboarding",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Opt-in per-agent install recipes for ACP CLIs from the setup UI; deliberately separated for its supply-chain trust decision.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4878",
      "rank": 714,
      "size": "XS",
      "importance": "low",
      "score": 30,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "Delete dead ox curl installer in prereqs registry; PAN-4852 builds ox from the pinned fork commit, so ~/.local/bin/ox is never used.",
      "rationale": "Its blocker PAN-4852 has closed, so the dependency is cleared; rank holds because nothing else about the issue changed.",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-1754",
      "rank": 715,
      "size": "M",
      "importance": "medium",
      "score": 39,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "model-catalog",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "surface + edit the host claude CLI default model (~/.claude/settings.json) from the Settings page",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1750",
      "rank": 716,
      "size": "M",
      "importance": "medium",
      "score": 39,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "codex-runtime",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "flywheel",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "UAT assembly/conflict agent",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1748",
      "rank": 717,
      "size": "M",
      "importance": "medium",
      "score": 39,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "reload-deploy",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "reuse uat-assembly conflict resolutions across generations (rerere or resolution replay)",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1685",
      "rank": 718,
      "size": "XS",
      "importance": "medium",
      "score": 39,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "model-catalog",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Show model capability icons in conversation dialogs + complete per-model vision (supportsImages) audit",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-1657",
      "rank": 719,
      "size": "M",
      "importance": "medium",
      "score": 38,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "review-pipeline",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "feat: one-off double-check reviews with a user-specified agent/harness + settings-managed default reviewer",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1656",
      "rank": 720,
      "size": "M",
      "importance": "medium",
      "score": 38,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "review-pipeline",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "skills",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Skills page: make it a full management surface (browse, review, edit, scope, sync status)",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6420",
      "rank": 721,
      "size": "S",
      "importance": "low",
      "score": 30,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "browser-host",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "stage-dock",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Design Mode Send to throws in a pane window (no DeckNavigationProvider); fix reuses PAN-6404's created-conversation message.",
      "rationale": "PAN-6404 merged (PR #6422), so this follow-up is unblocked; rank unchanged as a low-importance fix.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1655",
      "rank": 722,
      "size": "M",
      "importance": "medium",
      "score": 38,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "review-pipeline",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "skills",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Skills: scope by audience AND by agent role (conversation/work/review/ship/plan/test), sync accordingly",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6424",
      "rank": 723,
      "size": "M",
      "importance": "low",
      "score": 28,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "desktop-app",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "reload-deploy",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "stage-dock",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Dirty pane window can't follow a dashboard restart to a new origin; carry drafts across or show a clear moved state.",
      "rationale": "PAN-6404 merged (PR #6422), so this follow-up is unblocked; rank unchanged as a low-importance fix.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1654",
      "rank": 724,
      "size": "XS",
      "importance": "medium",
      "score": 38,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "skills",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "run lint:skills from source via tsx, skip CLI dist build (salvaged from PAN-1615 workspace)",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1653",
      "rank": 725,
      "size": "XS",
      "importance": "medium",
      "score": 38,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "batch local embedding in buildDocsIndex (salvaged from PAN-1617 workspace)",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5309",
      "rank": 726,
      "size": "S",
      "importance": "low",
      "score": 36,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "flywheel",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "CodeRabbit minor findings on the PAN-5283 Flywheel page redesign; verify each against main before fixing.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5308",
      "rank": 727,
      "size": "S",
      "importance": "low",
      "score": 36,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "cliproxy",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "CodeRabbit findings on the PAN-5282 CLIProxy v8 upgrade: config-write ordering, Windows upgrade staging.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-7075",
      "rank": 728,
      "size": "S",
      "importance": "low",
      "score": 36,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [
        {
          "zone": "host-memory",
          "source": "ai-inferred",
          "confidence": 0.3
        }
      ],
      "why": "Warn on very large or old conversations; the threshold is undecided and needs a few real records from memory-pressure.jsonl.",
      "rationale": "Rank held; PAN-7055 merged as #7079, so the records it needs can now be collected, but no evidence yet links conversation size or age to memory use.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1545",
      "rank": 729,
      "size": "XS",
      "importance": "medium",
      "score": 37,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "conversation-list",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "New Terminal button",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1542",
      "rank": 730,
      "size": "XS",
      "importance": "medium",
      "score": 37,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "Spawn-refusal modal: render the three-button workflow on dirty-workspace 409",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5578",
      "rank": 731,
      "size": "XS",
      "importance": "low",
      "score": 38,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "skills",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "tts-voice",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "pan-tts SKILL.md and EXTERNAL-EVENT-STREAM.md cite a private sidecar, port 3000, 2048-dim embeddings, stale catalog.",
      "rationale": "Rank unchanged; PAN-5481 (voice.mdx) closed, so that dependency is removed and the link target now exists.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1485",
      "rank": 732,
      "size": "S",
      "importance": "medium",
      "score": 32,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [
        {
          "zone": "conversation-runtime",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Remaining scope after #4655 auto-settle: day-10 archive + favorite clearing; close-or-keep is an operator call.",
      "rationale": "Rank unchanged; a 2026-11-02 comment confirms PAN-4655 delivers idle auto-settle, so only day-10 archive and favorite clearing remain (size M→S, score trimmed), still needs-refinement pending the operator close decision.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1443",
      "rank": 733,
      "size": "M",
      "importance": "low",
      "score": 15,
      "condition": "stale",
      "dependsOn": [],
      "zones": [
        {
          "zone": "xbrief-planning",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Specs live directly under .pan/specs now; only check that no stale legacy files remain under docs/prds/",
      "rationale": "Triage: no active/completed migration step exists any more; reduced to a one-line check for leftover legacy files.",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-1442",
      "rank": 734,
      "size": "M",
      "importance": "medium",
      "score": 36,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "tts-voice",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Follow-up to PAN-829: voice-sampler.html cleanup in pan-tts repo",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1223",
      "rank": 735,
      "size": "M",
      "importance": "medium",
      "score": 36,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "desktop-app",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Auto-update for users in the field (npm + desktop binaries)",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-1165",
      "rank": 736,
      "size": "M",
      "importance": "medium",
      "score": 36,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "review-pipeline",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Lightweight review path for small/trivial PRs",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1151",
      "rank": 737,
      "size": "XS",
      "importance": "medium",
      "score": 35,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "Anthropic Enterprise auth: distinguish from consumer subscription for Pi+Anthropic harness gating",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4360",
      "rank": 738,
      "size": "S",
      "importance": "medium",
      "score": 44,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "setup-onboarding",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Add pan claude upgrade and offer the Claude Code upgrade in pan install / pan sync; PAN-4359 has closed",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5911",
      "rank": 739,
      "size": "M",
      "importance": "medium",
      "score": 34,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [
        {
          "zone": "remote-fly",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Park idle Sprite links so Sprites pause instead of being destroyed; several design decisions still open in the body.",
      "rationale": "The Sprites provider PAN-5838 merged on 2026-12-03, so it is dropped from dependsOn; rank stays among the medium/low Sprites follow-ups.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1037",
      "rank": 740,
      "size": "M",
      "importance": "medium",
      "score": 35,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "terminal-delivery",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "xbrief-planning",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Retire 'planning-' tmux prefix",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3157",
      "rank": 741,
      "size": "XS",
      "importance": "medium",
      "score": 42,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "composer-chat",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "flywheel",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Rescoped: Awareness rail should show conv-flywheel as the Flywheel with its last tick (derive-status.ts) and link to /flywheel.",
      "rationale": "Rank held at 601: the rescope comment names the concrete data source (deriveFlywheelStatus/findLastTick) and target route, so condition moves from needs-refinement to ok.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5067",
      "rank": 742,
      "size": "M",
      "importance": "medium",
      "score": 54,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "skills",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Skill overrides: bad-YAML issue file is overwritten on write (data loss), license detection gaps, Pi ignores --pack silently.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4908",
      "rank": 743,
      "size": "S",
      "importance": "low",
      "score": 34,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "Other remote-not-enabled messages name no file and the dead verb 'pan remote setup'; reuse PAN-4905's remoteEnabledHint().",
      "rationale": "Its blocker PAN-4905 closed on 2026-11-03, so the remoteEnabledHint() helper exists; rank holds at 604 and the issue is now unblocked.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5130",
      "rank": 744,
      "size": "S",
      "importance": "medium",
      "score": 36,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "pan project add gains --issue-prefix for any tracker; --linear-team becomes a deprecated alias. Follow-up to closed PAN-51.",
      "rationale": "New small CLI ergonomics follow-up to the now-closed PAN-51 docs issue; clear spec, low blast radius, ranked with other medium score-36 items.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-947",
      "rank": 745,
      "size": "M",
      "importance": "medium",
      "score": 35,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "conversation-list",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "feat: project management actions in unified sidebar",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-903",
      "rank": 746,
      "size": "M",
      "importance": "medium",
      "score": 34,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "Detect ~/.claude.json corruption on startup and surface it in the dashboard",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-901",
      "rank": 747,
      "size": "XS",
      "importance": "medium",
      "score": 34,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "Settings: add Maintenance panel with Claude Code Organizer + Config Editor quick-launch",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4308",
      "rank": 748,
      "size": "S",
      "importance": "medium",
      "score": 38,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "conversation-runtime",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "remote-fly",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "session-vault",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Settle reaped Fly remote transcripts into the Session Vault; PAN-4295 auto-reap landed, still blocked by PAN-2609 (engine).",
      "rationale": "Dependency PAN-4295 closed; PAN-2609 remains, so rank unchanged.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-675",
      "rank": 749,
      "size": "M",
      "importance": "medium",
      "score": 33,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [
        {
          "zone": "agent-liveness",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "github-api",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "reload-deploy",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Deacon: detect API rate-limit events, surface on dashboard, auto-restart when window resets",
      "rationale": "Triage: now covered by deacon-lite's API-error nudge routine; verify against that routine specifically. Rank held.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-654",
      "rank": 750,
      "size": "L",
      "importance": "medium",
      "score": 33,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "setup-onboarding",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Project Setup Wizard",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-649",
      "rank": 751,
      "size": "M",
      "importance": "medium",
      "score": 33,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "Render Excalidraw drawings inline in Claude Code conversations",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-637",
      "rank": 752,
      "size": "XS",
      "importance": "medium",
      "score": 33,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "xbrief-planning",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Direct issue kickoff (skip planning) from dashboard UI",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-613",
      "rank": 753,
      "size": "M",
      "importance": "medium",
      "score": 33,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [],
      "why": "Investigate thinking effort levels for agents",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-452",
      "rank": 754,
      "size": "M",
      "importance": "medium",
      "score": 32,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "Conversation input bar",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-450",
      "rank": 755,
      "size": "M",
      "importance": "medium",
      "score": 32,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "Adopt remaining Effect patterns",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-5154",
      "rank": 756,
      "size": "L",
      "importance": "low",
      "score": 30,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [
        {
          "zone": "github-api",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "GitHub account, token and host per owner (work accounts, GHES). Not scheduled; needs a PRD first.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1066",
      "rank": 757,
      "size": "M",
      "importance": "medium",
      "score": 30,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "Complete PAN-1048 R5: retire dispatchParallelReview body and specialists.ts module",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2936",
      "rank": 758,
      "size": "M",
      "importance": "low",
      "score": 29,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "Handle loop.max_steps_exceeded: detect and nudge agents to continue instead of stranding them",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4373",
      "rank": 759,
      "size": "M",
      "importance": "medium",
      "score": 40,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "memory",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Optional Jev relevance filter for prompt-time memory injection candidates; both prerequisites have closed",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2868",
      "rank": 760,
      "size": "M",
      "importance": "low",
      "score": 28,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "desktop-app",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Desktop window opens at fixed 1400×900",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2767",
      "rank": 761,
      "size": "M",
      "importance": "low",
      "score": 28,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "codex-runtime",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Expose Codex app-server conversation controls in the dashboard",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-7316",
      "rank": 762,
      "size": "S",
      "importance": "low",
      "score": 30,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [],
      "why": "A list of flaky tests with counts, not a task: repair a listed test when it fails again. The recurring ones have their own issues.",
      "rationale": "Rank held: the body says it is a collection and not a task. Its two newest entries, the gate-queue and reload-supersede tests, were repaired by PAN-7364, which has merged.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2679",
      "rank": 763,
      "size": "M",
      "importance": "low",
      "score": 28,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "codex-runtime",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "conversation-runtime",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "skills",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "conv-lookup skill: resolve transcripts for codex and pi harness conversations",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2662",
      "rank": 764,
      "size": "M",
      "importance": "low",
      "score": 28,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "project-home",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Add project context-menu actions scoped to issues currently in the pipeline",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2645",
      "rank": 765,
      "size": "M",
      "importance": "low",
      "score": 28,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "composer-chat",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Add opt-in Observation-first conversation view",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-2635",
      "rank": 766,
      "size": "XS",
      "importance": "low",
      "score": 28,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "pay down the 152-error src/dashboard/server typecheck debt",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-5066",
      "rank": 767,
      "size": "M",
      "importance": "medium",
      "score": 52,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "codex-runtime",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "skills",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Project skills in .pan/skills skip the CLI workspace fallback, never refresh, lose to bundled skills, and never reach Codex/Pi.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4350",
      "rank": 768,
      "size": "M",
      "importance": "medium",
      "score": 40,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [
        {
          "zone": "swarm-strike",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Re-dispatch budget for foreman items; issue itself flags an unresolved conflict with the no-stored-state rule",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4003",
      "rank": 769,
      "size": "L",
      "importance": "medium",
      "score": 30,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "Parked: delete the ohmypi/omp harness, keep Pi; obsoletes 10 open ohmypi issues and shrinks PAN-3958's CH-7 scope",
      "rationale": "New this run (opened 2026-09-23). Operator has already decided OMP is going away, so the 10 open ohmypi: issues are dead weight until this lands; ranked just under PAN-3958 because both are parked on the same scheduling call, and the deletion is smaller and fully decided.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4368",
      "rank": 770,
      "size": "S",
      "importance": "medium",
      "score": 40,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "model-catalog",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Operator-run checklist: verify Sonnet 5.5 across switch-model, fork and compaction (model-locked thinking blocks)",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2622",
      "rank": 771,
      "size": "M",
      "importance": "low",
      "score": 27,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "cloister.toml materializes ALL defaults into the user file",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2600",
      "rank": 772,
      "size": "XS",
      "importance": "low",
      "score": 27,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "codex-runtime",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Retire the Codex TUI path after app-server burn-in (no-loss audit gate)",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2533",
      "rank": 773,
      "size": "XS",
      "importance": "low",
      "score": 27,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "workspace-docker",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "UAT workspace magic-link login 502: Traefik picks unreachable panopticon IP for multi-homed fe/api",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2514",
      "rank": 774,
      "size": "M",
      "importance": "low",
      "score": 27,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "Claude Code Traffic Inspector",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-2449",
      "rank": 775,
      "size": "M",
      "importance": "low",
      "score": 26,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "github-api",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "xbrief-planning",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "start-planning: GITHUB_REPOS env shadows projects.yaml github_repo; unknown IDs fall through to Linear and plan the wrong issue",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5608",
      "rank": 776,
      "size": "S",
      "importance": "low",
      "score": 35,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "order-books",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Orders routes resolve .pan from raw project.path, CLI via issue_routing; latent split for routed projects. Never fired yet.",
      "rationale": "Rank unchanged: its prerequisite PAN-5598 merged 2026-11-23, so the dependency is cleared; still a latent split that no registered project triggers.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3940",
      "rank": 777,
      "size": "XL",
      "importance": "low",
      "score": 30,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "Parked epic: event-driven plugin/hook system on pipeline-notifier + hygiene-scheduler; do not pick up until the journal has soaked",
      "rationale": "Epic container, parked by design until the post-cut event chain has soaked; never picked up directly. No child issues filed yet, so no contains edges.",
      "gate": "auto",
      "planning": "auto",
      "isEpic": true
    },
    {
      "issue": "PAN-2406",
      "rank": 778,
      "size": "S",
      "importance": "low",
      "score": 26,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "post-merge-closeout",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Remaining scope: findAllWorkspacePaths must also enumerate -strike-wt and named-suffix worktrees; gaps 1 and 3 are moot.",
      "rationale": "Rank held at 657; triage narrowed the scope to one enumeration gap, so condition moves to ok and size to S.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4823",
      "rank": 779,
      "size": "XL",
      "importance": "medium",
      "score": 32,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "Epic: Capacitor phone client for Anywhere without Tailscale; 15 children filed (#4828-4843); OD-1 settled; PAN-4774 done.",
      "rationale": "PAN-4774 (Anywhere release AC run) closed as completed, so that dependency is removed; rank held because the phone-app epic is feature work that still ranks below substrate items.",
      "gate": "auto",
      "planning": "auto",
      "isEpic": true
    },
    {
      "issue": "PAN-2353",
      "rank": 780,
      "size": "M",
      "importance": "low",
      "score": 26,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [
        {
          "zone": "anywhere-account",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "remote-fly",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Overdeck Anywhere P1b: Hermes external-agent bridge (scoped API + Fly 6PN)",
      "rationale": "Rank 663->661 (slot swap within the Anywhere set) to follow PAN-2350's 2026-09-28 recommended order; no other node moved.",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-5518",
      "rank": 781,
      "size": "S",
      "importance": "medium",
      "score": 50,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [],
      "why": "roles.<role>.harness validates but no pipeline spawn reads it; CLI help says it is a default. Needs honor-or-retire decision first.",
      "rationale": "New: misleading config and help text, but the body leaves open whether to honor or retire the key, so it is needs-refinement and ranked with decision-first work.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3133",
      "rank": 782,
      "size": "S",
      "importance": "low",
      "score": 26,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "xbrief-planning",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Evaluation spike for TRON encoding of prompt-bound xBRIEF payloads; savings are modest today since agents get a bounded slice.",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-5082",
      "rank": 783,
      "size": "XL",
      "importance": "medium",
      "score": 50,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "mcp-surface",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Move every MCP surface to SDK v2 for the 2026-07-28 spec while keeping 2025-11-25 clients; time it on PAN-5083 data.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2282",
      "rank": 784,
      "size": "M",
      "importance": "low",
      "score": 25,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "composer-chat",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "conversation-runtime",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Conversation view shows no history for ohmypi-harness conversations",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2091",
      "rank": 785,
      "size": "XS",
      "importance": "low",
      "score": 25,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "delete dead IssueCockpitBody cockpit subtree (8 files, superseded by IssueMissionControl)",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2085",
      "rank": 786,
      "size": "M",
      "importance": "low",
      "score": 25,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "agent-isolation",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Auto-isolate conversations in a lightweight git worktree (Conductor-style workspaces)",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2083",
      "rank": 787,
      "size": "M",
      "importance": "low",
      "score": 25,
      "condition": "ok",
      "dependsOn": [
        "PAN-1592"
      ],
      "zones": [
        {
          "zone": "composer-chat",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "workspace-docker",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Composer: a failed first send leaves the text in BOTH the composer box and the retry outbox",
      "rationale": "Re-derived github-ref dependency this pass: the body names #1592 as the outbox reload-durability prerequisite. Rank unchanged - the cross-reference is not new.",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-2074",
      "rank": 788,
      "size": "XS",
      "importance": "low",
      "score": 25,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "research: evaluate ponytail (DietrichGebert/ponytail) for prompt compression and consider building in-house",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-6976",
      "rank": 789,
      "size": "XL",
      "importance": "medium",
      "score": 40,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [],
      "why": "Epic wishlist: zero-setup open models (hardware fit, managed runtimes, every harness and machine); contains PAN-1643/4248/4275/6563.",
      "rationale": "New epic scored by its four open low and medium children; a wishlist with research items and phasing but no PRD yet.",
      "gate": "auto",
      "planning": "auto",
      "isEpic": true
    },
    {
      "issue": "PAN-5487",
      "rank": 790,
      "size": "XS",
      "importance": "low",
      "score": 28,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "xbrief-planning",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "pan scope --help says it moves xBRIEF files; the code rewrites status fields in place. Reword 5 descriptions.",
      "rationale": "New help-text cleanup; low impact, so it bands with low work.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2006",
      "rank": 791,
      "size": "M",
      "importance": "low",
      "score": 25,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "pipeline-state",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Pipeline semantics lock-down: Definition of Ready, pickup gates (parked/vetoed/blocks-main), unblock override, and Run definition",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-5550",
      "rank": 792,
      "size": "XS",
      "importance": "low",
      "score": 34,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "reload-deploy",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "pan reload --force is a no-op and help plus core-commands.mdx still claim a deploy-window bypass; remove or define it.",
      "rationale": "New: dead flag and stale help text left from the deploy-window removal; cosmetic, ranked with other low help-text fixes.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2005",
      "rank": 793,
      "size": "M",
      "importance": "low",
      "score": 24,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "backlog-sequencer",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "flywheel",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "xbrief-planning",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Backlog Sequencer: Pickup Forecast",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-2002",
      "rank": 794,
      "size": "XS",
      "importance": "low",
      "score": 24,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "desktop-app",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "[HUMAN-ONLY] Sign & notarize the macOS desktop build (Apple Developer ID)",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1958",
      "rank": 795,
      "size": "M",
      "importance": "low",
      "score": 24,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "Source-tagged programmatic delivery into pi conversation agents (extension sendUserMessage + input.source)",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1907",
      "rank": 796,
      "size": "M",
      "importance": "low",
      "score": 23,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "Generalize ToS gate: block ALL non-Claude-Code harnesses from Anthropic-subscription models; gray out + non-selectable + validate every…",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-1782",
      "rank": 797,
      "size": "M",
      "importance": "low",
      "score": 23,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "conversation-runtime",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Handoff forks stall at \"Injecting…\" then die on double 300s summary timeout",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1646",
      "rank": 798,
      "size": "M",
      "importance": "low",
      "score": 23,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "Rabbit-hole drift detection and lift-to-new-conversation",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1643",
      "rank": 799,
      "size": "M",
      "importance": "low",
      "score": 22,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "codex-runtime",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "local-models",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "model-catalog",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Extend local Ollama support to Codex + Claude Code harnesses and dashboard model picker",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1592",
      "rank": 800,
      "size": "M",
      "importance": "low",
      "score": 22,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "composer-chat",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "terminal-delivery",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "workspace-docker",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Composer: make ephemeral composer state reload-durable (pasted images + unsent/failed message text)",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1581",
      "rank": 801,
      "size": "M",
      "importance": "low",
      "score": 22,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "conversation-runtime",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "flywheel",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "review-pipeline",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Duplicate skills in picker: code-review collides with official plugin; beads/pan-flywheel/pan-handoff doubled across project+user sync",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1533",
      "rank": 802,
      "size": "M",
      "importance": "low",
      "score": 22,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "Fork-into-worktree from conversation branch chip",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-1483",
      "rank": 803,
      "size": "XS",
      "importance": "low",
      "score": 22,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "skills",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Distinguish general-use skills from Panopticon-only dev skills in pan sync",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1482",
      "rank": 804,
      "size": "M",
      "importance": "low",
      "score": 22,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "Token spend report should aggregate data from repo, not just local machine",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1481",
      "rank": 805,
      "size": "M",
      "importance": "low",
      "score": 22,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "costs",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Add cost-event telemetry for Caveman token savings",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1356",
      "rank": 806,
      "size": "M",
      "importance": "low",
      "score": 21,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "memory",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Extend the memory Observation pipeline to ad-hoc conversations",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1242",
      "rank": 807,
      "size": "M",
      "importance": "low",
      "score": 21,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "Create a new issue directly from a kanban column",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-1222",
      "rank": 808,
      "size": "M",
      "importance": "low",
      "score": 21,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "Project-templated DB lifecycle: auxiliary databases + seed refresh from prod",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1208",
      "rank": 809,
      "size": "M",
      "importance": "low",
      "score": 21,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "spanning-members",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Polyrepo: support non-feature 'main' workspaces alongside feature-*",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4298",
      "rank": 810,
      "size": "XL",
      "importance": "low",
      "score": 20,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [
        {
          "zone": "anywhere-account",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "remote-fly",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Anywhere paid tier: run agents on hosted Fly capacity; tenant isolation, credentials, metering open; PAN-1676 unbuilt",
      "rationale": "Billing PAN-4294 merged and closed 2026-11-16 and is dropped from dependsOn; PAN-1676 and the open design questions remain, so rank held.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1152",
      "rank": 811,
      "size": "XS",
      "importance": "low",
      "score": 21,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "workspace-docker",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Remove PANOPTICON_DEV env-var persistence",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1123",
      "rank": 812,
      "size": "XS",
      "importance": "low",
      "score": 20,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [],
      "why": "Channels delivery: surface failures, add a fallback. PAN-8474 and PAN-8520 remove Channels; close it after them.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1121",
      "rank": 813,
      "size": "M",
      "importance": "low",
      "score": 20,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "Context bloat: agents receive oversized prompts that exceed tool limits and force immediate compaction",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4248",
      "rank": 814,
      "size": "L",
      "importance": "medium",
      "score": 24,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "local-models",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "List, pull and delete local Ollama models (size, store, in-use) in CLI, dashboard and doctor; PAN-1641 sidecar has merged.",
      "rationale": "Its only blocker, the PAN-1641 Ollama sidecar, closed as completed, so it moves into the freed rank 711 slot ahead of other local-model work.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1117",
      "rank": 815,
      "size": "M",
      "importance": "low",
      "score": 20,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "memory",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Memory: pinned docs (long-form doc chunking + retrieval)",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1116",
      "rank": 816,
      "size": "M",
      "importance": "low",
      "score": 20,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "memory",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Memory: cross-project search mode",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1065",
      "rank": 817,
      "size": "M",
      "importance": "low",
      "score": 20,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "Validate issueId at every shell-string interpolation site (defense in depth)",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6563",
      "rank": 818,
      "size": "M",
      "importance": "low",
      "score": 22,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "local-models",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Basalt (Blackwell local inference) as a provider beside Ollama; live check needs Blackwell hardware the host lacks.",
      "rationale": "New issue, filed only. It is a well-specified provider addition modeled on the Ollama path, but it is speculative and cannot be verified live on the RTX 3090 host, so it ranks with the other low-importance local-model issues (PAN-1643, PAN-4248, PAN-4275).",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3971",
      "rank": 819,
      "size": "L",
      "importance": "low",
      "score": 20,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "backlog-sequencer",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Overdeck-native artifact pages (pan artifact publish + state door + dashboard listing); body says backlog only, Claude artifacts work today",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3823",
      "rank": 820,
      "size": "XS",
      "importance": "low",
      "score": 20,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [],
      "why": "Image-only report titled \"pan sync issue\"; needs the command, output text, and expected behavior",
      "rationale": "New this run: low/20 — Image-only report titled \"pan sync issue\"; needs the command, output text, and expected behavior.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1049",
      "rank": 821,
      "size": "M",
      "importance": "low",
      "score": 19,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [
        {
          "zone": "desktop-app",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Spike: evaluate Tauri v2 desktop shell",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-984",
      "rank": 822,
      "size": "XS",
      "importance": "low",
      "score": 19,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [
        {
          "zone": "mcp-surface",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Evaluate context-mode MCP server as session continuity + search layer",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-5431",
      "rank": 823,
      "size": "XS",
      "importance": "low",
      "score": 36,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "CodeRabbit minor follow-up on PR #5429 (PAN-5424): RELEASING.md direct vs transitive deps wording; native path in a test assertion.",
      "rationale": "New CodeRabbit follow-up with two Minor findings (one doc wording, one test path); placed in a free low-tier slot beside comparable minor follow-ups.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5629",
      "rank": 824,
      "size": "XS",
      "importance": "low",
      "score": 36,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "order-books",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "3 Minor CodeRabbit findings on merged PAN-5599 PR #5627: order-book docs wording and a post-backfill detail snapshot.",
      "rationale": "New advisory CodeRabbit follow-up with three Minor findings (two docs, one route snapshot); placed beside comparable minor follow-ups.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6188",
      "rank": 825,
      "size": "XS",
      "importance": "low",
      "score": 34,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "reload-deploy",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "1 Minor CodeRabbit doc finding on merged PAN-6182 PR #6186: asset-recovery note says blob: failures never reload; fix wording.",
      "rationale": "New issue: a one-line docs correction left over from the merged PAN-6182 CSP flake fix, so it ranks with the other low docs-only CodeRabbit follow-ups.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-7136",
      "rank": 826,
      "size": "XS",
      "importance": "low",
      "score": 30,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "2 Minor CodeRabbit findings on merged PAN-6953 PR #7113, both in the conversation-tree mockup source, not product code.",
      "rationale": "New this pass: placed with the documentation-only CodeRabbit follow-ups, because both findings concern mockup files that ship nothing.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-7985",
      "rank": 827,
      "size": "XS",
      "importance": "low",
      "score": 30,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "1 Minor CodeRabbit doc finding on merged PAN-7813 PR #7979: say that runs moved to the same instant merge.",
      "rationale": "New issue, placed with the other single Minor findings on documentation.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8012",
      "rank": 828,
      "size": "XS",
      "importance": "low",
      "score": 30,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "mobile-app",
          "source": "ai-inferred",
          "confidence": 0.7
        }
      ],
      "why": "1 Minor CodeRabbit finding on merged PAN-7975 PR #8009: keyboard navigation in the phone app's theme picker.",
      "rationale": "New issue, placed with the other follow-ups that hold only minor findings.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-8443",
      "rank": 829,
      "size": "XS",
      "importance": "low",
      "score": 30,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "1 Minor CodeRabbit finding on merged PAN-7927 PR #8425: one exclusion in the accessibility report needs evidence.",
      "rationale": "New follow-up, placed with the other findings that concern only documentation.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-6408",
      "rank": 830,
      "size": "XS",
      "importance": "low",
      "score": 34,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "1 Minor CodeRabbit finding on merged PAN-6385 PR #6406: ConversationHeader query key needs one failure contract; fix or close.",
      "rationale": "New auto-filed follow-up with a single Minor finding; placed with the other one-finding minor CodeRabbit follow-ups at rank 748.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-962",
      "rank": 831,
      "size": "M",
      "importance": "low",
      "score": 19,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [
        {
          "zone": "xbrief-planning",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Post-PAN-946: vBRIEF lifecycle follow-up plan",
      "rationale": "Triage: xBRIEF already ships file-based specs/continues under .pan/; verify remaining checklist items against the write-xbrief skill. Rank held.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5365",
      "rank": 832,
      "size": "S",
      "importance": "low",
      "score": 40,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [
        {
          "zone": "mcp-surface",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "MCP memory_add gains a source param now that PAN-5360 shipped; the supersedes-on-agent-surface decision is still open.",
      "rationale": "Its dependency PAN-5360 merged, so it is unblocked, but the supersedes policy is still an open decision, so it stays needs-refinement at the same rank.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-908",
      "rank": 833,
      "size": "M",
      "importance": "low",
      "score": 19,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "PAN-908: Make work-agent spawn limits configurable and overridable",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-898",
      "rank": 834,
      "size": "M",
      "importance": "low",
      "score": 19,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "Dashboard polling and WebSocket efficiency: remaining audit findings",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-853",
      "rank": 835,
      "size": "L",
      "importance": "low",
      "score": 19,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [],
      "why": "Evaluate terminal-bench@2.0 custom agent harnesses for Panopticon integration",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-4347",
      "rank": 836,
      "size": "S",
      "importance": "low",
      "score": 30,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "pan done appends continue.json decisions to the PR body so significant decisions outlive the workspace",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-797",
      "rank": 837,
      "size": "M",
      "importance": "low",
      "score": 18,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [
        {
          "zone": "costs",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Cost display: cache write tokens not shown separately; investigate Claude Code discrepancy",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-6568",
      "rank": 838,
      "size": "S",
      "importance": "low",
      "score": 30,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "okf-knowledge",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "okf viewer \"Referenced from\" list from references/inbound.yaml; blocked until eltmon/okf#14 defines the file format.",
      "rationale": "Parent PAN-6566 merged and closed, so it leaves dependsOn; rank unchanged because eltmon/okf#14 must still define the inbound.yaml format.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4275",
      "rank": 839,
      "size": "S",
      "importance": "low",
      "score": 20,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "local-models",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Prove a local Ollama model can finish a real work-agent task; gemma4:12b made zero tool calls. PAN-1641 has merged.",
      "rationale": "PAN-1641 closed as completed, which removes the merge blocker; rank unchanged because the open question is model capability, not the sidecar.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2836",
      "rank": 840,
      "size": "M",
      "importance": "low",
      "score": 24,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [
        {
          "zone": "okf-knowledge",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Placement presets now belong on eltmon/okf#4 after the OKF v0.2 redesign; migrate verb collides; re-scope or move upstream",
      "rationale": "Moved down from 331 because the OKF v0.2 redesign moved init into eltmon/okf, so this overdeck issue needs re-scoping against eltmon/okf#4 before it is workable here.",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-790",
      "rank": 841,
      "size": "L",
      "importance": "low",
      "score": 18,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "PAN-789: Eliminate remaining TanStack Query polling",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-786",
      "rank": 842,
      "size": "M",
      "importance": "low",
      "score": 18,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "xbrief-planning",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Post planning Q\\&A answers as issue comment",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-773",
      "rank": 843,
      "size": "XS",
      "importance": "low",
      "score": 17,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "Design prompt-style overlays with model hierarchy and scoped toggles",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-772",
      "rank": 844,
      "size": "M",
      "importance": "low",
      "score": 17,
      "condition": "stale",
      "dependsOn": [],
      "zones": [
        {
          "zone": "terminal-delivery",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Auto-resume ladder paths it names are gone; terminal-stack consistency now means the Herdr/tmux contract in TERMINAL-BACKENDS.md",
      "rationale": "Triage: the respawn/recovery paths named are gone; stale at the tail.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-769",
      "rank": 845,
      "size": "M",
      "importance": "low",
      "score": 17,
      "condition": "stale",
      "dependsOn": [
        "PAN-750"
      ],
      "zones": [
        {
          "zone": "review-pipeline",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Phase-transition history no longer accumulates in a record; a churn metric would be rebuilt from PR review cycles or the pipeline journal",
      "rationale": "Triage: the stored history is gone; stale at the tail.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-765",
      "rank": 846,
      "size": "M",
      "importance": "low",
      "score": 17,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "costs",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Preserve trailing zeros in cost displays",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-4425",
      "rank": 847,
      "size": "M",
      "importance": "low",
      "score": 26,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "deft-sageox",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Deft fork work in eltmon/directive (env off switch, external-orchestrator mode); outside the overdeck pipeline",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-750",
      "rank": 848,
      "size": "L",
      "importance": "low",
      "score": 16,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "Complete Metrics Page Redesign",
      "rationale": "Its dependency PAN-751 closed, so the dependency is removed; rank is unchanged because nothing else about the issue changed.",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-735",
      "rank": 849,
      "size": "M",
      "importance": "low",
      "score": 16,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "review-pipeline",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Settings page: review and configure overridden subagent model files",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-730",
      "rank": 850,
      "size": "M",
      "importance": "low",
      "score": 16,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "Add provider account telemetry for credits, balances, and usage",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-701",
      "rank": 851,
      "size": "XS",
      "importance": "low",
      "score": 15,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "model-catalog",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Quick-Create conversation via keystroke using Conversations-page default model",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-663",
      "rank": 852,
      "size": "XS",
      "importance": "low",
      "score": 15,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "workspace-docker",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Workspace frontend containers not auto-started for panopticon-cli self-hosted workspaces",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-622",
      "rank": 853,
      "size": "M",
      "importance": "low",
      "score": 15,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "YAML workflow DAGs: custom per-project pipeline definitions",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-623",
      "rank": 854,
      "size": "M",
      "importance": "low",
      "score": 15,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "connect-integrations",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "github-api",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Multi-channel workflow triggers: Slack, Discord, Telegram, GitHub webhooks",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-591",
      "rank": 855,
      "size": "XS",
      "importance": "low",
      "score": 14,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "Integrate Karpathy LLM guidelines into all Panopticon CLAUDE.md templates",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-568",
      "rank": 856,
      "size": "M",
      "importance": "low",
      "score": 14,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "terminal-delivery",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Kanban: Show workspace and tmux session counts in stats",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-461",
      "rank": 857,
      "size": "M",
      "importance": "low",
      "score": 13,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "post-merge-closeout",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Deep-wipe multi-step progress dialog",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2346",
      "rank": 858,
      "size": "XS",
      "importance": "low",
      "score": 10,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "docs: refresh AGENT_TYPES_INDEX.md to the post-Cut taxonomy in ROLES.md (xBRIEF items, foreman, conv-flywheel, worker role).",
      "rationale": "Rank held; triage gave a concrete refresh target, so condition moves to ok.",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-2345",
      "rank": 859,
      "size": "XS",
      "importance": "low",
      "score": 10,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "docs: rewrite pan-done.md against done.ts + done-preflight.ts; fix continue path; point MERGE link at MERGE-WORKFLOW.md.",
      "rationale": "Rank held; triage gave concrete source files and link targets, so condition moves to ok.",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-2344",
      "rank": 860,
      "size": "XS",
      "importance": "low",
      "score": 10,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [],
      "why": "docs: rewrite KANBAN-MODEL.md for the current pipeline; relabeled needs-rescope, so scope must be restated before work.",
      "rationale": "Rank held; the issue was relabeled needs-rescope, so condition moves to needs-refinement until the rewrite scope is restated.",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-2343",
      "rank": 861,
      "size": "XS",
      "importance": "low",
      "score": 10,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "docs: rewrite MISSION-CONTROL.md: state label from deriveStateLabel, membership, liveness.ts; review_status table is gone.",
      "rationale": "Rank held; triage named the current label sources the rewrite must describe.",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-2071",
      "rank": 862,
      "size": "XS",
      "importance": "low",
      "score": 9,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "agent-hooks",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "docs: add user-facing page for the Hooks system",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-2068",
      "rank": 863,
      "size": "XS",
      "importance": "low",
      "score": 9,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "docs: add user-facing page for Caveman (agent output compression)",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-2067",
      "rank": 864,
      "size": "XS",
      "importance": "low",
      "score": 9,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "docs: add user-facing page for RTK (Bash output compression)",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-1684",
      "rank": 865,
      "size": "XS",
      "importance": "low",
      "score": 9,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "build full marketing kit + plan (SEO, video list, channels) from MARKETING.md seed",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1683",
      "rank": 866,
      "size": "XS",
      "importance": "low",
      "score": 9,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "swarm-strike",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "docs: canonical agent session-prefix registry + reconcile role taxonomy (ROLES.md/AGENT_TYPES_INDEX/CLAUDE.md)",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-1474",
      "rank": 867,
      "size": "M",
      "importance": "low",
      "score": 9,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "Add ACKNOWLEDGEMENTS doc",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-1469",
      "rank": 868,
      "size": "M",
      "importance": "low",
      "score": 9,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "review-pipeline",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "End-to-end review and consolidation of all project documentation",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-674",
      "rank": 869,
      "size": "XS",
      "importance": "low",
      "score": 9,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "docs: add glossary of Panopticon domain terms",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-106",
      "rank": 870,
      "size": "M",
      "importance": "high",
      "score": 77,
      "condition": "stale",
      "dependsOn": [],
      "zones": [
        {
          "zone": "costs",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Cost prediction/estimation for in-progress work",
      "rationale": "Cost prediction/estimation for in-progress work — folds burn-rate estimation into the breaker.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-262",
      "rank": 871,
      "size": "M",
      "importance": "high",
      "score": 65,
      "condition": "stale",
      "dependsOn": [],
      "zones": [
        {
          "zone": "post-merge-closeout",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Refactor post-merge lifecycle into composable, idempotent operations",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-176",
      "rank": 872,
      "size": "M",
      "importance": "high",
      "score": 65,
      "condition": "stale",
      "dependsOn": [],
      "zones": [
        {
          "zone": "agent-hooks",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "PAN-176: Hook-enforced delegation guardrails for specialist agents",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-304",
      "rank": 873,
      "size": "S",
      "importance": "medium",
      "score": 49,
      "condition": "stale",
      "dependsOn": [],
      "zones": [],
      "why": "closeLinearDirect returns stepOk even when state update never happens",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-244",
      "rank": 874,
      "size": "S",
      "importance": "medium",
      "score": 49,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [
        {
          "zone": "post-merge-closeout",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Reopened: deep-wipe now removes worktree and branches; only a rare fallback path skips the prune. Narrow scope to that path.",
      "rationale": "Reopened by the backlog cleanup; the verifier found the normal deep-wipe path fixed and only a fallback skipping the prune, so the issue is no longer stale but needs its scope narrowed; rank unchanged.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4332",
      "rank": 875,
      "size": "M",
      "importance": "low",
      "score": 22,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "conversation-runtime",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Interop: continue t3code sessions in Overdeck and back via native transcripts; PAN-2609 Phase A has closed",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-113",
      "rank": 876,
      "size": "S",
      "importance": "medium",
      "score": 48,
      "condition": "stale",
      "dependsOn": [],
      "zones": [],
      "why": "Dashboard 'Start Agent' returns success before verifying agent actually started",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-49",
      "rank": 877,
      "size": "XS",
      "importance": "medium",
      "score": 48,
      "condition": "stale",
      "dependsOn": [],
      "zones": [],
      "why": "Fix CloisterService tests that require real runtime",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-294",
      "rank": 878,
      "size": "M",
      "importance": "medium",
      "score": 32,
      "condition": "stale",
      "dependsOn": [],
      "zones": [],
      "why": "Surface module initialization errors as system-level, not per-issue",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-277",
      "rank": 879,
      "size": "M",
      "importance": "medium",
      "score": 31,
      "condition": "stale",
      "dependsOn": [],
      "zones": [],
      "why": "Session reasoning capture & collaborative PRD refinement",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-255",
      "rank": 880,
      "size": "M",
      "importance": "medium",
      "score": 31,
      "condition": "stale",
      "dependsOn": [],
      "zones": [
        {
          "zone": "mcp-surface",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Agents lack awareness of MCP tools",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-252",
      "rank": 881,
      "size": "XS",
      "importance": "medium",
      "score": 31,
      "condition": "stale",
      "dependsOn": [],
      "zones": [],
      "why": "Disable Sync with Main button when workspace is up to date",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-243",
      "rank": 882,
      "size": "M",
      "importance": "medium",
      "score": 31,
      "condition": "stale",
      "dependsOn": [],
      "zones": [],
      "why": "Audit dashboard actions: ensure all are available via CLI",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-54",
      "rank": 883,
      "size": "L",
      "importance": "medium",
      "score": 31,
      "condition": "stale",
      "dependsOn": [],
      "zones": [],
      "why": "e2e command for full workflow integration test",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-37",
      "rank": 884,
      "size": "M",
      "importance": "medium",
      "score": 30,
      "condition": "stale",
      "dependsOn": [],
      "zones": [
        {
          "zone": "merge-door",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Support external PR selection for merge-agent",
      "rationale": "Rank 825->826: resolves a duplicate rank shared with a pinned in-workspace issue; impact assessment unchanged.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2775",
      "rank": 885,
      "size": "S",
      "importance": "low",
      "score": 20,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [
        {
          "zone": "agent-liveness",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "flywheel",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "reload-deploy",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Stale: targets boot-correlated reaping (boot reconciliation) deleted by the PAN-3917 cut (ca15def); re-triage or close",
      "rationale": "Triage: heartbeat-dead handling and sweep/reap logic changed substantially; verify boot-correlated false reaps against liveness-reconcile / closed-issue-reap. Rank held.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5033",
      "rank": 886,
      "size": "XS",
      "importance": "medium",
      "score": 46,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "agent-hooks",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "bots",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "OpenClaw Connect a bot snippet omits hooks.allowConversationAccess, so the needs-you summary stays off with no message.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3505",
      "rank": 887,
      "size": "XS",
      "importance": "low",
      "score": 20,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [
        {
          "zone": "flywheel",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Stale: targets the flywheel state write door deleted by the PAN-3917 cut (ca15def); re-triage or close",
      "rationale": "Triage: flywheelRunId and the main-push guard both still exist; verify the allowlist bug against current logic. Rank held.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5065",
      "rank": 888,
      "size": "L",
      "importance": "medium",
      "score": 44,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "agent-isolation",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Opt-in mode where a project's agents and gates stop seeing ~/.overdeck.env keys the project did not list.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-3321",
      "rank": 889,
      "size": "XS",
      "importance": "low",
      "score": 20,
      "condition": "stale",
      "dependsOn": [],
      "zones": [],
      "why": "Stale: targets pan unstick deleted by the PAN-3917 cut (ca15def); re-triage or close",
      "rationale": "Demoted from rank 490: the component this issue targets (pan unstick) was deleted by the PAN-3917 cut on main; the issue needs re-triage against the new tree or closure.",
      "gate": "auto",
      "planning": "skip"
    },
    {
      "issue": "PAN-299",
      "rank": 890,
      "size": "M",
      "importance": "low",
      "score": 13,
      "condition": "stale",
      "dependsOn": [],
      "zones": [],
      "why": "Granular session state persistence across context compaction",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-298",
      "rank": 891,
      "size": "M",
      "importance": "low",
      "score": 13,
      "condition": "stale",
      "dependsOn": [],
      "zones": [],
      "why": "Auto-detect package manager and runtime in workspace setup",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-297",
      "rank": 892,
      "size": "M",
      "importance": "low",
      "score": 12,
      "condition": "stale",
      "dependsOn": [],
      "zones": [
        {
          "zone": "agent-hooks",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Workspace templates: pre/post tool hooks for auto-format, typecheck, lint",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-271",
      "rank": 893,
      "size": "M",
      "importance": "low",
      "score": 12,
      "condition": "stale",
      "dependsOn": [],
      "zones": [],
      "why": "Auto-assign Linear project from project config when creating issues",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-228",
      "rank": 894,
      "size": "M",
      "importance": "low",
      "score": 12,
      "condition": "stale",
      "dependsOn": [],
      "zones": [],
      "why": "Shift-left post-edit diagnostics",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-227",
      "rank": 895,
      "size": "M",
      "importance": "low",
      "score": 12,
      "condition": "stale",
      "dependsOn": [],
      "zones": [],
      "why": "Phase gate validation",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-198",
      "rank": 896,
      "size": "M",
      "importance": "low",
      "score": 12,
      "condition": "stale",
      "dependsOn": [],
      "zones": [],
      "why": "Structured audit trail for agent actions",
      "rationale": "Rank held. The body did not change and still describes the product under its old name.",
      "gate": "auto",
      "planning": "interactive"
    },
    {
      "issue": "PAN-190",
      "rank": 897,
      "size": "M",
      "importance": "low",
      "score": 12,
      "condition": "stale",
      "dependsOn": [],
      "zones": [
        {
          "zone": "review-pipeline",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "PAN-190: Specialized reviewer prompts (industry best-practice checklists)",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-55",
      "rank": 898,
      "size": "M",
      "importance": "low",
      "score": 11,
      "condition": "stale",
      "dependsOn": [],
      "zones": [
        {
          "zone": "costs",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Track specialist costs with time period filtering",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-44",
      "rank": 899,
      "size": "M",
      "importance": "low",
      "score": 10,
      "condition": "stale",
      "dependsOn": [],
      "zones": [
        {
          "zone": "xbrief-planning",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Planning should fetch ALL issue context: comments, attachments, linked issues, discussions",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5449",
      "rank": 900,
      "size": "M",
      "importance": "low",
      "score": 36,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "deft-sageox",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Unblocked: PAN-4590 sast gate merged. A skipped sast scan renders as a green pass; add skipped state + findings list.",
      "rationale": "PAN-4590 merged on 2026-11-16, so this issue is now startable. The live gate shows a skipped scan as a pass, so it takes the freed rank 888, ahead of the pinned Semgrep children.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5434",
      "rank": 901,
      "size": "M",
      "importance": "low",
      "score": 32,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "agent-hooks",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "codex-runtime",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "workspace-docker",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Codex apply_patch post-edit Semgrep scan; needs a hooks.json composer shared with SageOx. PAN-4591 merged; live Codex probe first.",
      "rationale": "PAN-4591 (Semgrep in-session) merged on 2026-11-16, so this deferred slice is unblocked and takes the parent's freed slot at 889.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5453",
      "rank": 902,
      "size": "M",
      "importance": "low",
      "score": 28,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "anywhere-account",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "One-time $3 Creem 'Extra 50 GB relay' product, per-account relayCapBytes and a live entitlement push to connect. Billing landed.",
      "rationale": "Billing PAN-4294 merged and closed 2026-11-16, so this is unblocked; value still waits on relay users hitting the allowance, so rank held.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5029",
      "rank": 903,
      "size": "M",
      "importance": "medium",
      "score": 40,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [
        {
          "zone": "bots",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "mcp-surface",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Grok Build Tailscale reach can't work: pan mcp serve verifies tokens only against its own machine. Needs a design choice.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-4851",
      "rank": 904,
      "size": "S",
      "importance": "low",
      "score": 15,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [
        {
          "zone": "deft-sageox",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "review-pipeline",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Open question: opt-in Overdeck reviewer for Deft-pipeline issues; operator says low priority, do not plan or start without them",
      "rationale": "Rank kept at the bottom: PAN-4820 closed so the dependency is dropped, but the operator still parks this undecided low-priority question.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5207",
      "rank": 905,
      "size": "L",
      "importance": "low",
      "score": 15,
      "condition": "needs-refinement",
      "dependsOn": [
        "PAN-5202"
      ],
      "zones": [
        {
          "zone": "bots",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "tts-voice",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Parked by the operator: Flux meeting bots for Zoom, Teams, Meet, Slack as a paid integration. Do not start.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5456",
      "rank": 906,
      "size": "M",
      "importance": "low",
      "score": 22,
      "condition": "needs-refinement",
      "dependsOn": [],
      "zones": [
        {
          "zone": "anywhere-account",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "session-vault",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "+100 GB hosted vault add-on; billing model (Creem per-unit vs variants) undecided. PAN-4297 is closed.",
      "rationale": "Rank held. PAN-4294 and PAN-4297 are closed, so only the open billing choice is left.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5444",
      "rank": 907,
      "size": "XS",
      "importance": "low",
      "score": 36,
      "condition": "ok",
      "dependsOn": [],
      "zones": [
        {
          "zone": "agent-hooks",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "agent-isolation",
          "source": "ai-inferred",
          "confidence": 0.5
        },
        {
          "zone": "workspace-docker",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Two Minor CodeRabbit findings left on merged PR #5443: semgrep repo rules resolve from event cwd; hook tests not isolated from Docker.",
      "rationale": "New this pass: advisory CodeRabbit follow-up to merged PAN-4591, ranked with the other minor-finding follow-ups.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-5405",
      "rank": 908,
      "size": "S",
      "importance": "medium",
      "score": 46,
      "condition": "ok",
      "dependsOn": [],
      "zones": [],
      "why": "CodeRabbit follow-up on PR #5403: changes-query refetch after turns, Send menu keyboard/scheduling guard, tab-menu focus.",
      "rationale": "New CodeRabbit follow-up from the merged PAN-5295 PR; one Major and four Minor frontend findings, ranked with comparable follow-ups.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2423",
      "rank": 909,
      "size": "XS",
      "importance": "low",
      "score": 15,
      "condition": "stale",
      "dependsOn": [],
      "zones": [
        {
          "zone": "workspace-docker",
          "source": "ai-inferred",
          "confidence": 0.5
        }
      ],
      "why": "Likely fixed: rebuild now uses the PAN-3049 resolver (docker.ts:181) and reap has no hardcoded prefix; confirm and close.",
      "rationale": "Demoted: a 2026-11-23 comment and a code check show both the rebuild and reap hardcodes are gone, so only an operator close remains.",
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
      "from": "PAN-2079",
      "to": "PAN-2080",
      "type": "unblocks",
      "source": "github-ref",
      "confidence": 0.95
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
      "to": "PAN-4419",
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
      "from": "PAN-2350",
      "to": "PAN-8160",
      "type": "contains",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-2350",
      "to": "PAN-8161",
      "type": "contains",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-2350",
      "to": "PAN-8162",
      "type": "contains",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-2566",
      "to": "PAN-2565",
      "type": "contains",
      "source": "github-ref",
      "confidence": 1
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
      "to": "PAN-797",
      "type": "contains",
      "source": "github-ref",
      "confidence": 0.8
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
      "from": "PAN-4203",
      "to": "PAN-4204",
      "type": "unblocks",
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
      "from": "PAN-6335",
      "to": "PAN-7944",
      "type": "unblocks",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-6335",
      "to": "PAN-7960",
      "type": "unblocks",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-6976",
      "to": "PAN-1643",
      "type": "contains",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-6976",
      "to": "PAN-4248",
      "type": "contains",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-6976",
      "to": "PAN-4275",
      "type": "contains",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-6976",
      "to": "PAN-6563",
      "type": "contains",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-750",
      "to": "PAN-769",
      "type": "unblocks",
      "source": "github-ref",
      "confidence": 0.95
    },
    {
      "from": "PAN-7859",
      "to": "PAN-7860",
      "type": "unblocks",
      "source": "ai-inferred",
      "confidence": 0.95
    },
    {
      "from": "PAN-7860",
      "to": "PAN-7861",
      "type": "unblocks",
      "source": "ai-inferred",
      "confidence": 0.95
    },
    {
      "from": "PAN-7860",
      "to": "PAN-7862",
      "type": "unblocks",
      "source": "ai-inferred",
      "confidence": 0.95
    },
    {
      "from": "PAN-7861",
      "to": "PAN-7949",
      "type": "unblocks",
      "source": "ai-inferred",
      "confidence": 0.5
    },
    {
      "from": "PAN-7874",
      "to": "PAN-7859",
      "type": "unblocks",
      "source": "ai-inferred",
      "confidence": 0.5
    },
    {
      "from": "PAN-7887",
      "to": "PAN-7946",
      "type": "unblocks",
      "source": "ai-inferred",
      "confidence": 0.5
    },
    {
      "from": "PAN-7887",
      "to": "PAN-7958",
      "type": "unblocks",
      "source": "ai-inferred",
      "confidence": 0.6
    },
    {
      "from": "PAN-7887",
      "to": "PAN-7960",
      "type": "unblocks",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-7941",
      "to": "PAN-7944",
      "type": "contains",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-7941",
      "to": "PAN-7946",
      "type": "contains",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-7941",
      "to": "PAN-7947",
      "type": "contains",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-7941",
      "to": "PAN-7948",
      "type": "contains",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-7941",
      "to": "PAN-7949",
      "type": "contains",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-7941",
      "to": "PAN-7950",
      "type": "contains",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-7941",
      "to": "PAN-7951",
      "type": "contains",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-7941",
      "to": "PAN-7952",
      "type": "contains",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-7941",
      "to": "PAN-7953",
      "type": "contains",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-7941",
      "to": "PAN-7954",
      "type": "contains",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-7941",
      "to": "PAN-7955",
      "type": "contains",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-7941",
      "to": "PAN-7956",
      "type": "contains",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-7941",
      "to": "PAN-7957",
      "type": "contains",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-7941",
      "to": "PAN-7958",
      "type": "contains",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-7941",
      "to": "PAN-7959",
      "type": "contains",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-7941",
      "to": "PAN-7960",
      "type": "contains",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-7941",
      "to": "PAN-7961",
      "type": "contains",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-7941",
      "to": "PAN-8567",
      "type": "contains",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-7941",
      "to": "PAN-8568",
      "type": "contains",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-7944",
      "to": "PAN-7947",
      "type": "unblocks",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-7944",
      "to": "PAN-7958",
      "type": "unblocks",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-7946",
      "to": "PAN-7958",
      "type": "unblocks",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-7947",
      "to": "PAN-7948",
      "type": "unblocks",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-7948",
      "to": "PAN-7949",
      "type": "unblocks",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-7949",
      "to": "PAN-7960",
      "type": "unblocks",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-7950",
      "to": "PAN-7951",
      "type": "unblocks",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-7950",
      "to": "PAN-7955",
      "type": "unblocks",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-7950",
      "to": "PAN-7956",
      "type": "unblocks",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-7950",
      "to": "PAN-7957",
      "type": "unblocks",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-7951",
      "to": "PAN-7952",
      "type": "unblocks",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-7951",
      "to": "PAN-7953",
      "type": "unblocks",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-7952",
      "to": "PAN-7960",
      "type": "unblocks",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-7953",
      "to": "PAN-7960",
      "type": "unblocks",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-7954",
      "to": "PAN-7960",
      "type": "unblocks",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-7955",
      "to": "PAN-7960",
      "type": "unblocks",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-7956",
      "to": "PAN-7960",
      "type": "unblocks",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-7957",
      "to": "PAN-7960",
      "type": "unblocks",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-7958",
      "to": "PAN-7960",
      "type": "unblocks",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-7959",
      "to": "PAN-7960",
      "type": "unblocks",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-7961",
      "to": "PAN-7960",
      "type": "unblocks",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-8112",
      "to": "PAN-8137",
      "type": "unblocks",
      "source": "ai-inferred",
      "confidence": 0.4
    },
    {
      "from": "PAN-8135",
      "to": "PAN-8134",
      "type": "unblocks",
      "source": "ai-inferred",
      "confidence": 0.4
    },
    {
      "from": "PAN-8158",
      "to": "PAN-2625",
      "type": "contains",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-8158",
      "to": "PAN-4552",
      "type": "contains",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-8158",
      "to": "PAN-8133",
      "type": "contains",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-8158",
      "to": "PAN-8134",
      "type": "contains",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-8158",
      "to": "PAN-8135",
      "type": "contains",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-8160",
      "to": "PAN-8162",
      "type": "unblocks",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-8161",
      "to": "PAN-8162",
      "type": "unblocks",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-8452",
      "to": "PAN-8453",
      "type": "unblocks",
      "source": "ai-inferred",
      "confidence": 0.95
    },
    {
      "from": "PAN-8453",
      "to": "PAN-8454",
      "type": "unblocks",
      "source": "ai-inferred",
      "confidence": 0.95
    },
    {
      "from": "PAN-8454",
      "to": "PAN-8455",
      "type": "unblocks",
      "source": "ai-inferred",
      "confidence": 0.95
    },
    {
      "from": "PAN-8455",
      "to": "PAN-8456",
      "type": "unblocks",
      "source": "ai-inferred",
      "confidence": 0.95
    },
    {
      "from": "PAN-8456",
      "to": "PAN-8457",
      "type": "unblocks",
      "source": "ai-inferred",
      "confidence": 0.95
    },
    {
      "from": "PAN-8456",
      "to": "PAN-8461",
      "type": "unblocks",
      "source": "ai-inferred",
      "confidence": 0.95
    },
    {
      "from": "PAN-8457",
      "to": "PAN-8458",
      "type": "unblocks",
      "source": "ai-inferred",
      "confidence": 0.95
    },
    {
      "from": "PAN-8457",
      "to": "PAN-8460",
      "type": "unblocks",
      "source": "ai-inferred",
      "confidence": 0.95
    },
    {
      "from": "PAN-8458",
      "to": "PAN-8464",
      "type": "unblocks",
      "source": "ai-inferred",
      "confidence": 0.95
    },
    {
      "from": "PAN-8459",
      "to": "PAN-8460",
      "type": "unblocks",
      "source": "ai-inferred",
      "confidence": 0.95
    },
    {
      "from": "PAN-8460",
      "to": "PAN-8464",
      "type": "unblocks",
      "source": "ai-inferred",
      "confidence": 0.95
    },
    {
      "from": "PAN-8461",
      "to": "PAN-8462",
      "type": "unblocks",
      "source": "ai-inferred",
      "confidence": 0.95
    },
    {
      "from": "PAN-8462",
      "to": "PAN-8463",
      "type": "unblocks",
      "source": "ai-inferred",
      "confidence": 0.95
    },
    {
      "from": "PAN-8463",
      "to": "PAN-8464",
      "type": "unblocks",
      "source": "ai-inferred",
      "confidence": 0.95
    },
    {
      "from": "PAN-8565",
      "to": "PAN-8566",
      "type": "unblocks",
      "source": "ai-inferred",
      "confidence": 0.8
    },
    {
      "from": "PAN-8565",
      "to": "PAN-8570",
      "type": "unblocks",
      "source": "ai-inferred",
      "confidence": 0.95
    },
    {
      "from": "PAN-8574",
      "to": "PAN-8575",
      "type": "unblocks",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-8574",
      "to": "PAN-8576",
      "type": "unblocks",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-8574",
      "to": "PAN-8577",
      "type": "unblocks",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-8574",
      "to": "PAN-8578",
      "type": "unblocks",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-8575",
      "to": "PAN-8576",
      "type": "unblocks",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-8575",
      "to": "PAN-8578",
      "type": "unblocks",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-8576",
      "to": "PAN-8578",
      "type": "unblocks",
      "source": "github-ref",
      "confidence": 1
    },
    {
      "from": "PAN-8577",
      "to": "PAN-8578",
      "type": "unblocks",
      "source": "github-ref",
      "confidence": 1
    }
  ]
}
```
