# Flywheel state

Durable memory across Flywheel runs: substrate fixes the loop drove and
learnings worth keeping. Append only. No pipeline status, run ids, or counters.

## Substrate fixes

### PAN-4383 review never starts → PAN-4506 (2026-10-04)

- **What broke:** every re-review of PR #4387 launches a fresh Claude Code
  reviewer pane that sits at an empty prompt (0% context, no transcript). The
  kickoff is rejected by Herdr with `invalid_request: unexpected end of hex
  escape at line 1 column 4021`, both delivery attempts fail, and deacon-lite
  logs `review.stalled` then `review.stall-escalated`. It happened on the
  17:24 and 20:40 UTC review requests of 2026-10-03.
- **Evidence:** review pane `wPT:pK` empty prompt; lifecycle log
  `~/.overdeck/agents/agent-pan-4383-review/lifecycle.log` shows transcript
  `734d5f07-…jsonl` never created; `.pan/review/agent-pan-4383-review-4e585623/`
  holds only `context.json`, no report.
- **Fix:** PAN-4506 (kickoff text near char ~4000 serializes to JSON Herdr
  rejects; a non-retryable `invalid_request` must fail the dispatch instead of
  looking like a silent reviewer). Do not `pan review restart` PAN-4383 until
  PAN-4506 lands: the same kickoff fails the same way.

## Open observations (not yet diagnosed to file:line)

### God View sinks issues with active work agents into the doldrums (2026-10-04)

- An operator screenshot at ~03:34 UTC showed PAN-4256, PAN-4260 and
  PAN-4508 as `❄ … 1h idle` (stale orbs), while each issue's work agent
  (`agent-pan-<n>`) had written its transcript within the last minute.
- The ~1h age matches when each issue's planning agent finished. The planning
  agents' `state.json` still says `running` with dead panes, but that is by
  design (`src/lib/overdeck/planning-promotion.ts` comment above
  `projectPlanningAgentStopped`, PAN-3917/PAN-4210), so the label is not the
  fault.
- Frost accrues client-side from `idleMin` in
  `src/dashboard/frontend/src/components/GodView/confluence/RiverCanvas.tsx`
  (stale label at line 567, reset only in `thaw`). Next step: find which
  events reset an orb's `idleMin` and whether a work agent's events reach the
  orb that the planning agent created.

## Learnings

- A review that stalls twice with an empty reviewer pane is a delivery
  failure, not a slow reviewer. Run `grep -a "Kickoff delivery attempt"
  ~/.overdeck/logs/dashboard.log` before re-dispatching (`-a` is required:
  the log holds NUL bytes, so plain grep silently matches nothing).
- To judge whether a work agent is alive, read the transcript path its own
  `lifecycle.log` resolved (`agent-pan-<n>`), not the newest `*.jsonl` in
  the workspace's project dir: the planning session's transcript lives there
  too and can mask an idle work agent, or the reverse.

### God View frozen orbs and river misdraws → PAN-4522, PAN-4523 (2026-10-04)

- Resolves the open observation above. The planning agents were not the
  cause. A dashboard restart boots the read model with an empty
  `agentRuntimeById` (`src/dashboard/server/read-model.ts` boot state), the
  client snapshot reducer replaces its runtime map wholesale
  (`packages/contracts/src/event-reducers.ts` line 337), and God View falls
  back to the spawn-time `state.json` `lastActivity`, so every busy agent
  reads as idle since spawn until its next tool beat → PAN-4522.
- Layout overlap of the shelf and doldrums bands, merged issues held on the
  shelf by the close-out pause, and PLAN/REVIEW counters counting stopped
  agents → PAN-4523 (God View frontend only).
- Learning: right after a `pan reload`, the God View and any other
  `agentRuntimeById` consumer under-report activity. Do not diagnose agent
  idleness from them in the first minutes after a restart.

### Stale verification worker fails a fixed head → PAN-4527 (2026-10-04, needs-handoff)

- PAN-4498's re-review after a fix push joined a verification worker started
  on the previous head, which then failed the new head with the old head's CI
  result ("The CI test job already failed on this head (c9994b06)") although
  CI on the new head had passed. Root cause:
  `src/lib/cloister/verification-worker-supervisor.ts` line 178 treats every
  review-verification worker as `sameHead`, and `verification-runner.ts`
  reads CI for the launch-time `headShort`. Review machinery (TENET-10), so
  filed `needs-handoff`, not started.
- Instance recovery: told the agent the failure was stale and to re-request
  review on its current head. Tell: a `verification.failed` whose gate record
  names a different head than its `head8`, or a test gate at `0ms`, is this bug.

## Run rules (operator decisions)

### Go idle when the pipeline is clear; stuck is not clear (2026-10-04, PAN-4530)

- With auto-pickup off, when nothing is pickable and the pipeline is clear,
  write and push `.pan/flywheel/report.md`, print `phase=stopping
  needs-you=pipeline clear — ready for operator close-out`, stop scheduling
  ticks, and keep the conversation open. Only the operator ends the run. Use
  `phase=stopping`, not `phase=idle`: the watchdog re-sends `/pan-flywheel`
  after any other stale tick (PAN-6346).
- Clear = every drained issue merged, deployed (`/api/health` `buildCommit`
  contains it) and closed out or waiting only on automatic verify-on-main.
  Not in flight: `needs-handoff` / operator-decision items, parked or vetoed
  issues, other projects' long-paused agents.
- If an in-flight issue cannot move without the operator, keep ticking and
  name the blocker; a stopped loop must always mean clear, never stuck.
- PAN-4530 carries the skill-text change (needs-handoff, TENET-10).

### Overnight restart approval is per-run, never standing (2026-10-04)

- The operator authorized `pan restart approve` for the 2026-10-04 night only,
  after each merge with CI green on the exact `origin/main` tip, then verifying
  `/api/health` `buildCommit` contains the merge. Ask again on every new run.

### Doomed verification holds the single CPU admission slot → PAN-4531 (2026-10-04, needs-handoff)

- Verification runs all local gates (~25 min) before reading the CI test
  verdict, so a head whose CI already failed still holds the machine-wide
  admission slot, blocking every other verification and the agent's own
  isolation test runs (PAN-4259 at 04:37). Root cause:
  `src/lib/cloister/verification-runner.ts` ~line 581 computes `ciTestRed`
  after the gates. Not fixed by hand: killing a worker mid-run risks wedging
  its verification state.
- Learning: overnight throughput is bounded by the serialized gate queue,
  not by agents. Check `~/.overdeck/verification-workers/admission/owner.json`
  before calling a long verification "stuck".

### Restart during verification loses the review dispatch → PAN-4532 (2026-10-04, needs-handoff)

- Verification workers survive a dashboard restart, but the waiter that
  dispatches review after `passed` dies with the old process; the deacon's
  re-request then ignores the finished result
  (`verification-worker-supervisor.ts` line 174 joins only result-less
  workers) and re-runs every gate. PAN-4515 lost a passed verification this
  way after the 04:21 deploy.
- Run rule until PAN-4532 lands: never approve a dashboard restart while any
  `dist/verification-worker.js` process is alive. Deploy in a gap between
  verifications.
- Recovery for a restart-lost dispatch (until PAN-4532 lands): when the
  journal shows `verification.passed` but no reviewer spawned, and the newest
  `.overdeck/verification/*.json` `head8` equals both the workspace HEAD and
  the PR `headRefOid` with a clean tree, run `pan review restart <id>`. It
  dispatches the reviewer without re-verifying. Letting the deacon re-request
  instead re-runs every gate. Used on PAN-4257 (2026-10-04 04:57).
- Collision warning for that recovery: deacon-lite re-requests a lost
  dispatch on its own within minutes ("a dashboard restart during verification
  left the review undispatched"), and that re-request starts a full
  re-verification. On PAN-4498 and PAN-4508 (05:06) the deacon fired within a
  minute of `pan review restart`, giving each a reviewer plus a duplicate
  verification. Run `pan review restart` only right after `verification.passed`
  lands, and check that the journal has no later `review.requested` from
  deacon-lite first. Do not kill a duplicate worker: the supervisor records a
  killed worker as an `error`, which feeds back to the agent and adds a round.

### Deploys blocked by a comment the boot preflight reads as an import → PAN-4541 (2026-10-04, critical)

- Every `pan reload` since `66777e339e4` (PAN-4508) aborts with "Deployment
  cannot resolve custom from …/dist/dashboard/server.js". The preflight's
  regex scanner (`src/lib/bundle-imports.ts` line 16) matches `from "custom"`
  in a JSDoc comment PAN-4508 added to `src/lib/jev/settings-validation.ts`.
  The old dashboard keeps running (the preflight works); nothing ships.
- Learning: a failed reload leaves the gate `idle` and only says why in the
  reload log, so a deploy watcher that only checks `buildCommit` sees
  "not deployed" and nothing else. Read the newest `reload-*.log` after every
  reload attempt.
- Learning: a background deploy loop ran twice (origin unknown), which could
  race two reloads. Guard any deploy script with `flock`.

### Run end 2026-10-04 ~10:45 UTC: pipeline clear, loop idle

- 19 PRs merged, deployed and closed overnight. Close-out is NOT automatic
  here (`close_out.auto` unset): merged and deployed issues stay
  `verifying-on-main` until `pan close <id> --force` runs (no `--accept-*`).
  PAN-4543 removed the two flaky refusals (deploy probe vs the event-loop
  stall from sync cost reads; stale `running` verification artifacts).
- Throughput lesson: the night's bottleneck was the serialized gate queue
  plus the verification/merge bugs PAN-4527/4531/4532/4534/4540, not agents.

### Operator decisions after the 2026-10-04 run

- Release v0.65.0 (cut 2026-10-04).
- SHOULD-level review findings (CodeRabbit's included) that merge unaddressed
  are listed in every run report under "Unaddressed SHOULD-level review
  findings". The operator picks which become issues; none are auto-filed.
- Verification/auto-merge bugs PAN-4527/4532/4531/4540/4534 go through one
  supervised handoff (conversation 3230, held until the operator sends it).
- Two concurrent quality gates with a pressure fallback → PAN-4546
  (needs-handoff). Automatic close-out restored → PAN-4547 (needs-handoff;
  until it lands, the Flywheel closes deployed issues itself with
  `pan close <id> --force`, never with an override).

### Run start 2026-10-24 08:10 UTC (conversation 3302)

- `pan show <id> --health` is not a reliable stall signal on Herdr: it calls
  working agents `stuck` because the CLI never registers the transcript
  heartbeat lookup (`src/lib/agents/liveness.ts` line 72; registration only in
  `src/lib/runtimes/index.ts` line 162) → PAN-4595 (needs-handoff, agents
  runtime). Until it lands, judge activity by the newest transcript mtime
  under `~/.claude/projects/<workspace-slug>/` and workspace file changes.
- `pan show --health` on an issue still in planning pings `agent-<id>` and
  reports `dead`; the live agent is `planning-<id>`. Expected, not a stall.
- Conversation 3230 (the PAN-4527/4532/4531/4540/4534 held handoff) was never
  sent; its session ended 2026-10-15 with no transcript, and its worktree
  base is 352 commits behind main. The dashboard shows it as "no saved
  history" → PAN-4596 (needs-handoff, conversation live-control).
- 2026-10-24 08:25 UTC, operator-approved: conversation 3230 archived; the
  bundle restarted as conversation 3304 in `~/Projects/hoff-verify-merge-2`
  (fresh from `origin/main` `e8b715cf814`, refreshed brief with re-verified
  line numbers). PAN-4595 and PAN-4596 started with `pan start --plan auto`
  on the operator's request despite the needs-handoff marking. Watch both
  for PAN-4554 (planning finalizes but no work agent spawns).
- `pan handoff self` fails from the Flywheel's Bash ("Could not determine the
  current conversation"); name the source explicitly: `pan handoff conv-flywheel`.
- 2026-10-24 ~08:50 UTC: the merge train has not assembled a UAT batch since
  2026-09-20 (overdeck) / 2026-08-14 (MYN), so the Flywheel UAT card offers only
  the "Escape hatch: Merge one feature to main…" link; Awaiting Merge also
  drops approved PRs after 5 min (PAN-4597). Operator asked to restore
  in-Overdeck merging → PAN-4598 + PAN-4597 as supervised handoff conversation
  3305 (`~/Projects/hoff-merge-train`). Until they land, merge a ready
  feature with the Flywheel UAT card's "Merge one feature to main…" link.
- PAN-4584 deployed (build 8a41a2dff) and closed with `pan close --force`.
- 2026-10-24 08:43 UTC: operator granted the Flywheel merge authority for
  approved, green, clean PRs on a green main (memory
  `flywheel-may-merge-ready-prs`). Merged #4587 (PAN-4583) through
  `POST /api/issues/PAN-4583/merge`. The issue view's Merge action is hidden
  by the same 5-minute `ready` flag as Awaiting Merge
  (`issueActions.ts` line 553) → added to PAN-4597.
- `pan flywheel status` `liveAgents: 0` on a working issue usually means the
  agent ended a turn while a background task runs: Herdr reports the pane
  `agent_status: done` (✳ title) and `paneIsLive`
  (`src/lib/flywheel/derive-status.ts` line 162) drops `done` panes. Read the
  transcript tail before treating it as a stall (PAN-4585, PAN-4589,
  2026-10-24).
- Hold `pan reload` while `pgrep -af dist/verification-worker.js` shows a
  worker; the serialized gate queue means waiting for a gap between issues.
- A `pan handoff` conversation working in its own `hoff-*` worktree opens
  PRs the pipeline never sees: no `workspaces/feature-pan-<n>` means no
  verification, no review, and `pan review request` fails "Workspace does not
  exist". Every handoff brief must say: when a PR is ready, remove the hoff
  worktree, `pan workspace create PAN-<n>`, confirm HEAD = PR head, then
  `pan review request PAN-<n>` (sent to conversations 3304 and 3305 at 09:20).
- 2026-10-24 09:30 UTC disk cleanup (operator-approved): removed 19 MYN
  worktrees whose HEAD was on origin/main with no local changes (re-verified
  per repo, then `git worktree remove`), plus `docker image prune -a`
  (12.6 GB). `/` went from 29 GB to 48 GB free. Kept: cohesion,
  feature-min-1072, feature-min-1078, intro-video-api, restic-retry,
  hoff-restic (tracked brief edit, MIN-1053 open), site-style, and the
  papers-please and tindra workspaces. Restic home backups failed 8 times in
  7 days, all from a full disk on 2026-10-22.
- Merged #4600 (PAN-4582) at 09:32 through the merge door.
- 2026-10-24 10:20 UTC, operator-approved speedups: (1) local verification
  gates for panopticon-cli trimmed to install + typecheck + CI-deferred test
  in ~/.overdeck/projects.yaml (backup `projects.yaml.bak-2026-10-24-gates`;
  machine memory `overdeck-local-gates-trimmed`); CI owns lint, build and the
  server smoke test. (2) PAN-4546 (two concurrent gate slots) started with
  `pan start --plan auto` despite needs-handoff, on the operator's word.
  (3) PAN-4531 (skip gates when CI already failed) is in conversation 3304.
- Handoff-built issues have no xBRIEF, so verification fails
  `incomplete-plan-items`; handoff agents must write an xBRIEF and record items
  (told 3304/3305; added to PAN-4605).
- 2026-10-24 10:25 UTC operator instruction for THIS run: start no new
  work. When every in-flight Overdeck issue has merged (PAN-4583, 4585,
  4589, 4595, 4596, 4597, 4598, 4527, 4532, 4531, 4605, 4546, plus 3304's
  remaining PAN-4540 and PAN-4534, and the docs issue PAN-4609), cut an npm release with
  `pan release stable --version X.Y.Z`, push main + tag, write the report,
  then pause the Flywheel.
- PAN-4610 (2026-10-24): a verification worker can wait forever in CPU
  admission when another poller deletes its half-written ticket. Symptom:
  `phase: queued`, `admittedAt: null` for 30+ min and no
  `~/.overdeck/verification-workers/admission/waiter-*.json` for that issue.
  Recovery: stop the worker pid and `pan review request <id>`. Fix folded into
  PAN-4546. Used on PAN-4532 at 10:40.
- concerns.md conflicts recur on concurrent PRs (PAN-4595 hit it twice on
  2026-10-24) → PAN-4614 (`merge=union` in .gitattributes), started. The
  merge door rebases onto main, so a PR GitHub calls CLEAN can still be
  refused for a conflict. A first "not approved at PR HEAD" refusal right
  after a review lands can be stale PR facts; retry once after ~1 min.
- 2026-10-24 11:30: 95 of 99 CI runs on main that day came from
  `chore(workspace)` bookkeeping commits, starving PR checks → PAN-4618
  (paths-ignore `.pan/**` on push), started. Mistake: I started PAN-4616 by
  guessing the new issue's number; stopped it with `pan kill` and commented.
  Always read the number from `gh issue create` output before `pan start`.
- 2026-10-24 11:50: CI has no `concurrency` group, so superseded runs keep
  their runners (48 unfinished runs, 12 on one PR branch). Cancelled 34
  superseded runs by hand (kept each PR's head run and main's newest run);
  permanent fix added to PAN-4618. When reading main's CI state after a
  cancel, skip `cancelled` conclusions.
- Handoff-built issues hit a third gate: `pan plan finalize` refuses without a
  PRD draft (`.pan/drafts/pan-<n>.md`, PRD-first gate). Recipe for adopting an
  outside PR into the pipeline: pipeline workspace → short PRD → finalize →
  Item: commits + `pan task done` per item and AC (push after each) →
  `pan review request`. Conversation 3304 told to do this for PAN-4527, 4532,
  4531, 4540, 4534 at 12:00; all of it belongs in PAN-4605's fix.
- Cancel queued `chore(workspace)` runs on main while PAN-4618 is pending;
  the sequencer commits every few minutes.
- Release step for this run (operator, 12:55 UTC): before `pan release
  stable --version 0.70.0`, add an `<Update label="v0.70.0">` block to
  `changelog.mdx` with the user-facing changes since v0.69.0 (and move the
  matching `CHANGELOG.md` "Unreleased" items), commit
  `docs(infra): changelog for v0.70.0`, push main; see docs/RELEASING.md
  "Update the public changelog" and the pan-release skill.
- 2026-10-26 20:10 UTC (conv 3341): PAN-4630 (PR #4631, critical herdr PATH
  fix, CI green, CLEAN) stalled since 2026-10-25 20:22. Cause: PAN-4605's
  adoption path starts review (`pr-adoption-review.ts` line 133) but
  verification still runs `checkIncompletePlanItems`
  (`verification-runner.ts` line 816); only strikes pass `skipPlanChecklist`
  (`merge-strike.ts` line 50). No xBRIEF → `incomplete-plan-items`, and the
  feedback has no work agent to reach. Filed PAN-4636 (needs-handoff).
  Instance recovery: `pan start PAN-4630 --plan auto` so a planner writes the
  plan and a work agent records items on the existing PR head.
- PAN-4626's planner ran via `pan plan --auto` (plan-only), so it waits for
  the operator's `released` label; it is not a PAN-4554 instance.
- 2026-10-26 20:24 UTC: `pan start <id> --plan auto` on an adopted outside PR
  works as the instance recovery for PAN-4636. The planner finalized, the work
  agent recorded the items on the existing PR head, and verification passed
  in 17 minutes (PAN-4630). The first try failed with a transient
  "Tracker API error (github): fetch failed"; one retry succeeded.
- The merge door counts the "Non-blocking flake lane" CI job as a pending
  check (`summarizeStatusCheckRollup`, `src/lib/cloister/pr-facts.ts`
  line 242). The job usually takes about 5 min, but it can hold an approved
  PR for up to its 30-minute timeout. Seen once (PAN-4633); file it if it
  happens again.
- 2026-11-01 05:45 UTC (conv 3399): PAN-4645, 4648, 4649 and 4295 were
  refused with `stack-unhealthy` ("No Docker containers found"). The spawn
  self-heal rebuild (`spawn-prep.ts` near line 1101) failed with "all
  predefined address pools have been fully subnetted" (dashboard.log, not the
  systemd journal). Cause: the `init-perms` service in
  `infra/.devcontainer-template/docker-compose.devcontainer.yml.template`
  (PAN-2777) has no `networks:`, so every Overdeck stack adds an empty
  `<project>_default` network: two subnets per workspace, about 13 stacks per
  host. Filed PAN-4663 (`network_mode: none`), started with `--plan auto`.
  Instance recovery: `docker network rm` on the 11 empty
  `overdeck-feature-pan-*_default` networks (32 → 21). Distinct from PAN-3900
  (orphaned networks from removed worktrees). Check `docker network ls | wc -l`
  against ~31 whenever a stack rebuild fails.
- 2026-11-01 06:05 UTC: Anywhere epic (#2350, plan `.pan/drafts/pan-2350.md`
  rev 5) handed to the Flywheel by conv 20261029-6880 with operator approval.
  Ignore order book 2026-08-08-overdeck-anywhere (draft reference only).
  Start-when-prereqs-merged map: PAN-4650 (4645, 4646 mockup approved),
  PAN-2356 (4645, 4330, 4648), PAN-4404 (4645), PAN-4654 (4645), PAN-4656
  (4645, 4628), PAN-4651 (4650, 4649), PAN-4652 (4645, 4295, 4650), PAN-4296
  (4652), PAN-4638 (4651, 4652). PAN-4646 is a mockup only (no PR): surface,
  never merge or close. Operator authorized acknowledging agent-count
  guardrails for these launches, never memory or CPU.
- Guardrail acknowledgement has no CLI flag. Recipe: POST
  `/api/agents` with header `x-overdeck-internal-token: $(cat
  ~/.overdeck/internal-token)`, `origin: http://127.0.0.1:3011`, body
  `{"issueId":..,"role":"work","startedBy":"flywheel:conv-flywheel",
  "guardrailAcknowledgedWarnings":["agent_count_high","agent_count_ceiling"]}`.
  Any other `startedBy` is refused ("Invalid internal startedBy provenance").
- Until PAN-4663 merges, every new Overdeck stack recreates an empty
  `_default` network; remove empty `overdeck-feature-pan-*_default` networks
  each tick (32 → 26 at 06:00).
- PAN-4666 (needs-handoff): flywheel status drops agents whose Herdr pane says
  `done` (turn finished, process alive). Confirm liveness with
  `pan show <id> --health`, never the status list, before any respawn.
- 2026-11-01 06:15 UTC: PAN-4669 (needs-handoff): `idle-stack-reaper.ts`
  line 166 checks tmux sessions only, so on Herdr it stops every running
  agent's server/frontend containers after 10 min. Same class as PAN-4666
  (liveness decided outside `liveness.ts`). The dashboard offered "Start" on
  PAN-4643 while agent-pan-4643 was working, and the click failed with
  "Invalid CSRF token"; cause not yet found (token derivation is stable,
  dashboard not restarted since 2026-10-26). Operator also asked: deploy
  #4637 (7c97ec4ddaa) via `pan reload` on green main CI and verify
  buildCommit; track PAN-4626 (agent started by the operator).
- 2026-11-01 06:10 UTC: the PAN-4643 "Start work" + "Invalid CSRF token" was
  the simple-mode issue page: `postJson` in `lib/simple/useSimpleActions.ts`
  sends no CSRF header (every simple action 403s), and `isPlanReadyToStart`
  (`lib/simple/derive.ts`) lets an idle, finished planner override a running
  work agent. Filed and started PAN-4670. `pan reload` builds into the idle
  generation, then waits for `pan restart approve` from the operator; the
  reload process exits after the build, so check `/api/health` buildCommit
  with `git merge-base --is-ancestor` before calling it deployed.
- 2026-11-01 06:25 UTC: operator rule (memory `coderabbit-advisory-not-blocking`):
  review CodeRabbit findings when it posts; when rate-limited or silent, merge
  without it. The review context ingests CodeRabbit only at review start, so
  check for newer coderabbitai[bot] inline comments before every merge
  (PAN-4671, needs-handoff). Missed findings on #4662/#4637 → PAN-4672.
- 2026-11-01 06:35 UTC: PAN-4675 (needs-handoff). A `gh` network timeout in
  `addLabel` (`merge-agent.ts` ~line 500, `Effect.promise`) aborted
  PAN-4299's post-merge lifecycle after the merge door had merged it; the
  door then answers "Already merged". Instance recovery: `pan kill <id>`
  (stops agent and stack), then `pan close <id> --force` passed with no
  override. `pan close` blocks on a confirmation prompt: always pass
  `--force` and `< /dev/null` from the loop.
- 2026-11-01 07:15 UTC: sending late CodeRabbit findings to a work agent does
  not stop the merge train. PR #4667 (PAN-4642) merged at 07:02 while the
  agent was fixing them, and post-merge stopped the agent with the fix
  uncommitted; follow-up PAN-4681. Next time hold the PR first with
  `pan merge` (cancels the actionable auto-merge row), then route findings.
- Same merge turned main red with an unrelated flake
  (`run-gh.test.ts`, ledger appends race: PAN-4680, started). Re-ran failed
  jobs (run 41283191295 attempt 2). `gh run list` timed out on the workflow
  listing; `gh api repos/eltmon/overdeck/actions/runs?branch=main` works.
- 2026-11-01 07:55 UTC: PAN-4690 (needs-handoff). Review dispatch
  (`review-agent.ts` ~457, `clearFeedbackFiles` → `clearFeedbackForIssue`)
  rewrites the tracked `.pan/continues/<ID>.xbrief.json` without committing,
  so the dirty-tree gate blocks the review it was dispatching. Symptom:
  `verification.passed` then no reviewer, and dashboard.log "could not
  re-request the undispatched review — Workspace has uncommitted changes".
  Recovery: confirm the only dirty file is the continue file, commit it as
  bookkeeping on the feature branch, push, `pan review request <id>` (re-runs
  verification). Hit PAN-4643 and PAN-4626.
- 2026-11-01 08:05 UTC: PAN-4690 is a chain, not one bug. Reaper (PAN-4669)
  stops server/frontend → review spawn rebuilds the stack before spawning the
  reviewer and the rebuild hangs (containers "stuck Created") → review never
  dispatches → deacon re-request blocked by the continue file that
  `clearFeedbackForIssue` dirties on every dispatch (`writeContinueState`
  always bumps `updated`). Hit 4643, 4626, 2354, 4330. The commit-and-rerequest
  recovery only works when the stack is healthy at dispatch; until PAN-4669 and
  PAN-4690 land, every review is at risk.
- 2026-11-01 08:10 UTC: operator approved the machinery fixes for PAN-4669 and
  PAN-4690. Launched as strikes (`pan strike`), not `pan start`: the normal
  review path is what they fix, and strike PRs go to the operator to merge,
  which keeps the supervision TENET-10 asks for.
- 2026-11-01 09:10 UTC: PAN-4697 planner waited 40+ min on its plan critic
  (`agent-pan-4697-worker-1`, codex gpt-6-sol) that never started: state.json
  `status: starting`, appserver-events.jsonl held only remoteControl/account
  notifications and one `foreign-thread` thread/started, no turn. Hypothesis:
  the Codex app-server host never delivered the first prompt. Single instance;
  file it if a second worker sticks in `starting`. Recovery: `pan kill
  <worker>`, `pan tell planning-<id>` to re-run the critic and finalize.
- Conflict cascade: every merge re-conflicts all approved PRs on the
  package.json test:frontend-subset line, each costing a re-review. PAN-4697
  fixes it; land it first. (Use `git pull --rebase origin main` here: a
  multi-branch `git fetch` makes a bare `git pull --rebase` fail.)
- 2026-11-01 09:35 UTC: PAN-4702 (strike). GitHub stamped some records about
  an hour ahead today (mergedAt, review submitted_at; US DST change). The merge
  gate's `latestTrustedVerdicts` (`pr-facts.ts` ~785) ranks by submittedAt, so
  a stale ancestor-commit approval with a future stamp hid the head approval
  on #4699, #4692, #4686 ("not approved at PR HEAD" though GitHub shows it).
  Dismissing does not help (DISMISSED counts as a verdict). Fallback: after
  ~10:00 UTC re-request review so a fresh head approval outranks them.
- Verification-stuck cap: after 3/3 failed verification attempts the pipeline
  pauses the work agent as an operator signal (PAN-4628). When the failure is
  concrete, `pan unpause agent-<id>` resumes it and delivers queued mail.
- GitHub timestamp skew (2026-11-01) also scrambles CI `created_at`. Read
  main's verdict by run number:
  `gh api "repos/eltmon/overdeck/actions/workflows/ci.yml/runs?branch=main&per_page=6" --jq '.workflow_runs | sort_by(-.run_number)'`.
  Note the skill's `gh run list` query can time out; this endpoint has not.
- 2026-11-01 11:05 UTC: PAN-4710 (needs-handoff). Deferred planning hand-off
  retries (`deferred-handoff.ts` `defaultSpawn` ~150) send no guardrail ack,
  unlike the first hand-off, so they fail at "agent count high" and end in a
  silent `handoff.abandoned` gave-up. Cost PAN-4663 and PAN-4670 three hours.
  Each tick, scan workspaces whose last handoff.* entry is `handoff.abandoned`
  with no live agent and an unmerged issue; relaunch with `pan start <id>`.
- Re-staging a deploy: a `pan reload` waiting for restart approval keeps the
  build it staged. When main moves on while it waits, kill it and start a new
  one so the approval ships current main. Find it with
  `ps -eo pid,args | grep "[p]an reload"`: `pgrep -f "pan reload"` inside a
  `for … kill` also matches the shell running it and kills that shell
  (exit 144, 2026-11-01).
- 2026-11-01 13:06 UTC: PAN-4645 (Anywhere foundation) merged (#4715). Launched
  `pan start --plan auto` for PAN-4650, PAN-2356, PAN-4404, PAN-4654, PAN-4656.
  Still gated: PAN-4651 (4650), PAN-4652 (4650), PAN-4296 (4652), PAN-4638
  (4651, 4652). Every other Anywhere prerequisite (4330, 4648, 4628, 4649, 4295)
  is merged. Watch the five hand-offs for PAN-4710 give-ups.
- 2026-11-01 18:10 UTC: PAN-4650 merged (#4731). Launched PAN-4651 and
  PAN-4652 (`pan start --plan auto`). Anywhere remaining: PAN-4296 (waits on
  4652), PAN-4638 (waits on 4651 and 4652). Every other wave issue is merged
  and closed. PAN-4724 (cost rollup) is confirmed live: the
  getCostsByIssueSnapshot slow warning stopped at the 17:48 deploy.
- 2026-11-01 18:30 UTC: main red after PAN-4650 merge (run #12451). Not a
  flake: the re-run failed identically. `tests/e2e/linked-conversation-title-bar.spec.ts`
  starts a Vite dev server and a browser inside the default unit shards; the
  cold page load times out at 180 s on main (it passed on the PR). Fix
  PAN-4732 started, told to plan the smallest unblock first (slow convention
  or CI quarantine via `readQuarantineList`). A re-run that fails the same way
  means stop treating it as a flake. Hold merges and deploys until green.
- 2026-11-01 20:25 UTC: PAN-4652 raised a `pan ask` decision (od-3dc41e82) to
  re-attach its worktree after its own live Fly test detached HEAD. Flywheel
  verified it non-destructive (detached commit is a main commit, branch holds
  all pushed work, tree clean) and told the agent to `git switch` and withdraw
  the ask, rather than leave it blocked for the absent operator. `pan answer`
  only answers pane menus; `pan ask` decisions are answered in the dashboard
  Needs-you, or the asking agent withdraws them.
- A second `pan reload` started while one waits for approval exits at once
  with "restart in progress (held by PID …)"; the waiting one keeps its older
  staged build. Always stop the waiting reload first (find it with
  `ps -eo pid,args | grep "[n]ode .*bin/pan reload"`), then start the new one,
  and read the new log's first lines to confirm it started (2026-11-01 tick 98
  missed PAN-4727 this way until tick 102).
- 2026-11-01 23:58 UTC: the auto-merge scheduler (`auto-merge-scheduler.ts`,
  rows in overdeck.db `pending_auto_merges`) already merges approved, green,
  non-strike PRs after a 5-minute cancel window, and re-schedules when the PR
  head changes. Flywheel merge-door merges race it (PAN-4296: countdown reset,
  then "merged" mid-countdown; the row settled as `blocked: PR is already
  merged`). Going forward: let the scheduler merge; Flywheel only cancels
  (`pan merge cancel <id>`) to hold for unanswered CodeRabbit findings, and
  clears blockers. Strike PRs (`strike/<id>`) are excluded on purpose
  (PAN-3973): the operator merges them.
- 2026-11-02 00:20 UTC: strike PRs have been unmergeable through Overdeck since
  #4066 / PAN-4384 (Sept 25-29). `merge-gate.ts:136` requires head approval for
  every door, strikes included, and the operator authors strikes, so they cannot
  self-approve. Filed PAN-4750 (needs-handoff, merge route). Until it lands,
  strike PRs merge on GitHub by the operator. The Flywheel board's
  `PAN-<n>-STRIKE` rows are a parse artifact of `feature-pan-<n>-strike`
  dirs (PAN-4752).
- Operator 2026-11-02: roles.flywheel.maxAgents 4 -> 8; auto_pickup_backlog stays
  OFF. "Nothing pickable" means no ready+released backlog items, which is
  different from an empty pipeline. Say so explicitly when reporting.
- 2026-11-02 03:02 UTC: a push made after approval (for example, CodeRabbit fixes)
  leaves GitHub `reviewDecision=APPROVED`, but the merge gate wants an approval of
  the exact head, so the train skips the PR and logs nothing (PAN-4759 #4768,
  approved 1d360ce2d, head 697a05f82). Check `overdeck=<state> <sha>` against the
  head, not just reviewDecision. When routing CodeRabbit findings, always tell the
  agent to finish with `pan review request <id>` after pushing.
- 2026-11-02 03:15 UTC, operator launch queue (Anywhere finish + t3code parity; the
  2026-08-08 order book is finished, so do not use it):
  - Fly, in order, at most 3 at once (they touch the same files):
    4682, 4748, 4685, 4683, 4738, 4739, 4740, 4741, 4743, 4734, 4722, then 4696
    (verify reap and heartbeat after 1-10 merge).
  - Non-Fly, any time: 4775, 4776 (it stops at an operator checkpoint, which is
    expected), 4661.
  - LAST, after the Fly items merge: 4774 (release acceptance AC-1..15).
  - t3code parity, any time: 4653, 4655, 4657, 4658, 4659, 4660.
  - Watch PAN-4710: a planned issue with no work agent needs `pan start` again.
- 2026-11-02 03:20 UTC, queue change from the operator: do NOT start PAN-4776. The
  operator is deploying services/account and services/connect themselves. Its
  planner, started 03:12, was stopped and the workspace kept. HOLD PAN-4774 until
  PAN-4682 AND PAN-4748 merge; its body is being rewritten to run the hardware
  tests on Fly VMs.
- 2026-11-02 06:15 UTC, operator: hosted services are LIVE (account.overdeck.ai and
  connect.overdeck.ai; smoke `node scripts/anywhere/smoke-hosted.mjs` passes).
  PAN-4776 is closed; never start it. Start PAN-4774 as soon as #4796 (PAN-4748) is
  merged AND deployed. Tell its agent the hosted services are up and that it can sign
  Fly VMs in with `pan account login` (device flow): it should send the device code to
  conv-flywheel, and the operator has authorized the Flywheel to approve that code in
  the browser.

## 2026-11-02 12:35Z — stale workspaces stall PRs pushed from elsewhere (PAN-4810)
- Handoff PRs #4783/#4790/#4802 sat 5h without review. Cause: verification merges origin/main into the pipeline workspace without first moving it to the PR head (verification-runner.ts:116-125), so it verifies a tree missing the PR's newest commits; adoption refuses a stale existing workspace (pr-workspace-adoption.ts:220-233, workspace-head-mismatch), which also skips the PAN-4786 adopted-PR checklist exemption. Filed PAN-4810 (needs-handoff, routed to conv 3466). Instance recovery: reset 4772 to PR head (approved next cycle); worktree-removed 4785/4801 (journals backed up) and re-adopted.
- The loop went silent 07:56Z-12:20Z after an idle compaction: no heartbeat fired. Re-arm the background sleep on every resume.
- Operator correction (via Anywhere orchestrator): hold PAN-4774 until PAN-4740, 4741, 4743, 4734, 4722 and 4696 have merged and deployed.

## 2026-11-02 15:50Z — close-out "no pull request found" is a swallowed read error (PAN-4821)
- Three close-outs (PAN-4748, 4810, 4813) failed "no pull request found on the forge" for merged PRs, each the first close-out after a pan reload; all passed on immediate retry. dod-gate.ts:302-305 maps any fetchIssuePullRequest error to null, so a failed forge read is reported as absence, and the error response is cached. Filed PAN-4821 and started it via pan start.
- PAN-4810 shipped (#4814): verification now moves the workspace to the PR head before syncing main, re-decides the adopted-PR checklist skip at the checklist step, and a feedback-only continues file is not a plan. PAN-4803 closed as covered by #4802.
- Heartbeat now uses ScheduleWakeup (~1000s): the background sleep heartbeat was reaped once under host memory pressure, which silently stopped the loop.

## 2026-11-02 16:30Z — operator hold: PAN-4823 native phone app epic
- HOLD all 15 children (4828 4829 4830 4831 4833 4834 4835 4836 4843 4837 4838 4839 4840 4841 4842): never pan start any until PAN-4774 (Anywhere release acceptance) passes AND the release ships.
- After release, start in PRD build order (.pan/drafts/pan-4823.md): wave 1 = 4828, 4831, 4833; wave 2 = 4829, 4835; wave 3 = 4834, 4830, 4836, 4843; wave 4 = 4837; wave 5 = 4838, 4840, 4839.
- PAN-4841 (store/console setup) and PAN-4842 (docs) are orchestrator-driven: never start them.

## 2026-11-02 17:35Z — operator queue: Shared Sessions remaining slices
- share.overdeck.ai is deployed and smoke-tested; slice 1 is live.
- HOLD every remaining slice until the Anywhere release ships (same hold as PAN-4823). They may run alongside the PAN-4823 phone-app issues (separate code areas).
- Order (per each issue's Depends-on): PAN-4473 -> PAN-4474 -> PAN-4475; then PAN-4476, PAN-4477, PAN-4479, PAN-4480 in parallel; then PAN-4478 (needs 4476); PAN-4482 last (needs all).
- PAN-4481 (hosted web join page): HOLD for an operator decision; start only when the operator gives the answer.
- 2026-11-02 operator decision: PAN-4481 (hosted web join page) = BUILD IT. Hold released: queue it after PAN-4475 with slices 4476/4477/4479/4480 (still only after the Anywhere release ships). Conflict rule: PAN-4481 and phone-app PAN-4831 both touch services/account/src/pkce.ts, so never run them at the same time; start whichever comes second only after the first has merged.

## 2026-11-02 20:32Z — Fly queue done; PAN-4774 started
- All Anywhere Fly prerequisites merged and deployed (build 194adf91f96). Started PAN-4774 (release acceptance run); the operator's hosted-services and `pan account login` device-flow note was posted as an issue comment and sent to the planner. When the agent sends a device code, the Flywheel approves it (operator-authorized). PAN-4823 phone-app and Shared Sessions slices stay held until PAN-4774 passes and the release ships.

## 2026-11-02 23:40Z — PAN-4774 acceptance result: not releasable yet
- PAN-4774 posted AC-1..AC-15: 7 passed, 5 failed, 3 approximated. Defects filed: PAN-4859 (Open in editor targets ssh-remote+127.0.0.1), PAN-4860 (issue prefix with digits), PAN-4861 (removed SSH host's dashboard restarted by pan up supervisor), PAN-4862 (relay uses only UDP TURN URL), PAN-4863 (AC-10 needs a real VPS after a release that ships connect). Started 4859/4860/4861/4862; 4863 is operator/infra.
- AC-3 Tailscale-on-this-host is blocked on the operator decision (Flywheel declined to install system software / sign into the tailnet without authorization).
- Release still gated: PAN-4823 phone app and Shared Sessions slices stay held until the Anywhere release ships.

## 2026-11-03 02:28Z — Anywhere fixes deployed and closed
- Build 530ee175e8c is live and includes all PAN-4774 fixes: PAN-4774 (#4864), 4859 (#4867), 4860 (#4865), 4861 (#4866), 4862 (#4868). All five closed out; close-out PR lookup worked first try (PAN-4821 fix live).
- Deploy note: a reload started by another session held the restart lock ~2h with a pre-merge build; after the operator approved it, a second reload was needed. Starting a reload while another is pending is refused ("restart in progress"), so check the lock holder's build before telling the operator one approval ships everything.
- Release gate remaining (operator): AC-3 Tailscale on this host, AC-10 real VPS (PAN-4863), PAN-4862 live Fly relay check (device code needs operator OK), then `pan release stable`. PAN-4823 phone app and Shared Sessions slices start after the release ships.

## 2026-11-03 03:00Z — operator answers
- PAN-4773 decided: no auto-merge hold; CodeRabbit findings route to the work agent, which fixes the ones it agrees with and replies on the PR with its reason for each rejection. Routed to the merge-systems handoff (conv 3466, TENET-10).
- Release: ship as-is as v0.73.0; the Flywheel cuts it (`pan release stable --version 0.73.0`, then push main and the tag), but HOLD until the operator sends "go release". Known post-release gaps: AC-3 Tailscale on this host, AC-10 VPS (PAN-4863), PAN-4862 live relay re-check.
- After the release ships: start PAN-4823 phone-app wave 1 (4828, 4831, 4833) and Shared Sessions PAN-4473, per the recorded orders and the PAN-4481/PAN-4831 pkce.ts conflict rule.
- Standing rule (operator memory operator-decides-only-real-tradeoffs): decide routine pipeline and policy questions myself; only product direction, money, unapproved external publication or irreversible actions go to the operator. Fly device-code approvals: ask in this conversation, not via the operator dashboard.

## 2026-11-03 03:40Z — v0.73.0 cut
- Operator said "go release". Changelog drafted by a subagent (no "t3code"; features spelled out), finalized and committed (f92fcebfa65); `pan release stable --version 0.73.0 --skip-tests` (main CI already green on 04f8bccc9df; host must not run the full suite) made 7de98491242 + tag v0.73.0. PAN-4869 had no PR yet, so it goes in the next release.
- Gotchas: `pan release` needs a fully clean tree including untracked files (moved two .impeccable tool folders aside and restored them); the agent main-push guard refuses the release commit (package.json version bumps) — operator-directed release pushes use OVERDECK_OPERATOR_PUSH=1.
- Next: when the Release workflow publishes, start PAN-4823 wave 1 (4828, 4831, 4833) and Shared Sessions PAN-4473.
- 2026-11-03 operator: PAN-4869, PAN-4871 and PAN-4872 ship as a patch release (v0.73.1) when all three have merged and deployed. Cut it the same way as v0.73.0 (changelog block first, `pan release stable --version 0.73.1 --skip-tests` after green main CI, OVERDECK_OPERATOR_PUSH=1 for main, push tag). No separate "go" needed.
- 2026-11-03 03:55Z: v0.73.0 SHIPPED (Release workflow green; @overdeck/core, contracts, desktop 0.73.0 published 03:46-03:48Z; registry lag of a few minutes). Release hold lifted: started PAN-4828, PAN-4831 (phone wave 1) and PAN-4473 (Shared Sessions chain head). PAN-4833 takes the next free slot. Remember PAN-4481 must not run while PAN-4831 is in flight (pkce.ts).
- 2026-11-03 05:05Z: v0.73.1 cut and pushed (9c82bc4ee1e, tag v0.73.1): PAN-4869, 4871, 4872 (deployed, closed) plus PAN-4773 CodeRabbit routing (#4870) and PAN-4828 phone-app contracts (#4876), both CI-green on main. Next: deploy #4870/#4876 once main CI is green, close PAN-4773 and PAN-4828.
- 2026-11-03 05:50Z: v0.73.1 Release npm job failed on an order-dependent test (projects-rename.test.ts 401; filed and started PAN-4881); failed jobs re-run (run 41582696575). Started PAN-4882 (post-release gap checks: PAN-4862 live relay on Fly + re-run AC-2/3/4/6/15). Operator approves those Fly device codes: relay each code to the operator in this conversation, do not approve myself.
- 2026-11-03 06:15Z: HOLD home pan reload until PAN-4882 reports its Fly VMs torn down (live re-run pinned to home build b1d9d9dc554 / @overdeck/core 0.73.0 on the VMs). Cancelled reload41; restart gate empty.
- 2026-11-03 07:35Z: PAN-4882 done: AC-4, AC-6, AC-15 passed live; AC-2/AC-3 relay not-run (three device codes expired unapproved over 57 min). PAN-4862 live relay check is still an open gap. Home reload hold lifted; reload42 started from green main 2ea5e137e89.

- 2026-11-03 ~09:45Z memory pressure (operator report): PSI full avg300 ~18, swap 100%, 2 GB available. Top consumer was an orphaned scratchpad probe from the PAN-4888 work agent, `vitest run --root / <scratchpad>/probe.test.ts` (12 GB RSS after 4 min, parent reaped). `--root /` makes Vitest crawl the whole filesystem. Killed it and told the agent not to rerun it; PSI fell to 0 and available memory rose to 16 GB. One instance so far, so no issue filed; if another agent's probe outlives its shell, file the class (agent-spawned Vitest outside the quality-gate admission queue, no RSS cap). Also seen: about 17 PAN-4852 worker panes (~280 MB each, 4-6 h old), from another conversation, not this loop's.
- 2026-11-03 operator approved reload43 (build cb48d77e245, includes #4870/#4876/#4877/#4880/#4883/#4884). Closed out PAN-4773, 4828, 4831, 4473, 4833 and 4881. reload44 started for #4889/#4890/#4891.

- 2026-11-03 13:26Z clean host reboot (systemd shutdown, not OOM) killed reload44 and the PAN-4835/PAN-4475 work agents; resumed both (cause known: reboot, resume_agents_on_restore=false). reload45 shipped b569adb781e (#4889-#4892), closed out PAN-4474, 4882, 4829, 4888.
- Standing rule (orchestrator, 2026-11-03): the Flywheel approves its own deploy restarts with `pan restart approve` once the reload build succeeds; restart approval is never a needs-you item. Recorded as project memory flywheel-self-approves-deploy-restarts.

- 2026-11-03 PAN-4903 (Codex first message lost on herdr spawn) went through a supervised handoff (conv 3547), because conversation spawn is live-control (TENET-10). Root cause from the handoff: Codex conversation readiness never waited for the app-server socket, so the first message raced it and fell back to a tmux paste; fixed in #4907, and linked rows now carry spawnError. Learning: my handoff brief omitted the detach step, so `pan review request` refused adoption (branch checked out in hoff-pan-4903). Every handoff brief must end with: push, `git switch --detach`, then `pan review request <id>` (memory detach-branch-before-review-request).

- 2026-11-03 PAN-4917 filed + started: the CI `Prompt change trailer gate` (ci.yml:147-158, checkout fetch-depth 0 under timeout-minutes 5) timed out in checkout three times while GitHub was slow. A cancelled check counts as red, so main's run 41686923189 read `cancelled` (blocked deploy), and `evaluateConflictRepairGate` (merge-gate.ts, `facts.checks === 'red'`) declined to repair #4911/#4915, which sat approved + CONFLICTING with no repair while #4916 (green trailer) got one. Cause confirmed from job logs; re-ran the failed jobs once on main, #4911 and #4915. Learning: when the conflict-repair patrol skips an approved conflicting PR, check its head for a red/cancelled check first. Also: do not hand-nudge conflicts; the patrol does it (I sent PAN-4479 a redundant pan tell earlier).

- 2026-11-03 PAN-4918 (six Anywhere UI polish issues) is owned by conversation 20261103-87f8; the Flywheel does not start it.

- 2026-11-03 PAN-4925 filed + started: CI test-shard 3/4 intermittently ends with 'Worker exited unexpectedly' while all tests pass (2 of 8 main runs: c61fa3e86e9 attempt 1, 96d40a2186b attempt 1), no OOM/signal marker in the log. Each one turns main red; re-ran the shard once. Recurrence = class, so filed instead of re-running silently.

- 2026-11-03 PAN-4903 (#4907): verification passed 16:05Z, reviewer agent-pan-4903-review started 16:06Z, then nothing for 5h; review dir had only context.json (no report). Hypothesis: the reviewer session hung or died across the day's reloads without the review convergence gate re-dispatching it. First recovery: pan review restart PAN-4903. If it stalls the same way again, file the class (a reviewer with no report for hours is not re-dispatched).

- 2026-11-03 Operator queue: epic PAN-4927 (Overdeck MCP for agents and bots, PRD .pan/drafts/pan-4927.md), run through the pipeline alongside the phone app and Shared Sessions. Waves (an item starts once its wave's deps merged, within the agent cap):
  W1 4930, 4931, 4948, 4952 (started 21:2xZ) | W2 4932, 4936, 4939, 4944, 4945, 4949 | W3 4933, 4934, 4937, 4938, 4940, 4941, 4943, 4946, 4947, 4950, 4951 | W4 4942, 4953, 4954, 4955, 4956 | W5 4935, 4957 | last 4958 (docs).
  PAN-4950 also needs phone-app 4829/4833/4834/4835 (all merged 2026-11-03). Anything under services/ (PAN-4948 first) needs a production Worker redeploy after merge: tell the operator, they run wrangler. Never publish the integration packages to external registries.
  Also started independent of the epic: PAN-4929 (polyrepo root npm install blocks pan start for MYN, high priority); PAN-4896 (macOS connect prints Linux-only systemd-run warning) queued for the next free slot.

- 2026-11-03 Operator decision: PAN-4959 (Anywhere account management page) phase 1 ships now as a READ-ONLY page for invite-allowlisted testers, without waiting for billing PAN-4294. Phase 1 = services/account page (identity, plan free/tester, relay traffic vs 50 GB with reset date, machines with Remove, Delete account) + dashboard Settings > Anywhere Account card (identity, plan, relay used, Manage account link, PKCE Sign in). No checkout/upgrade/Add 50 GB/prices (phase 2 with PAN-4294). services/account change => tell the operator to redeploy the Worker after merge. Started 21:4xZ.

- 2026-11-03 ~21:50Z disk crisis: 6 starts at 15-17 GB free (PAN-4929/4930/4931/4948/4952/4959) took the disk to 4.9 GB in ~20 min. Each workspace costs ~2+ GB after the floor check (bun install + per-workspace Docker stack + 1.94 GB container-node-modules volume), and planning-only sessions already build the stack. Filed PAN-4961 (floor is point-in-time, not reserving). Cannot start it yet: the floor itself refuses new workspaces under 10 GB. Holding all new starts (PAN-4896, epic wave 2, PAN-4961) until the operator frees space. Learning: never start more workspaces than (free GB - 10) / 3 at once.

- 2026-11-03 ~22:00Z disk 4.5 GB: removed three dangling Docker volumes that hold only rebuildable caches (myn-feature-min-1072_desktop-target 2.34 GB, _desktop-cargo 0.27 GB, myn_feature_min_1039_wave3_fix1_review_node_modules 1.65 GB) -> 9.3 GB. Left the dangling *postgres*/redis volumes alone (data).

- 2026-11-03 23:5xZ operator clicked Merge batch to main on the Merge train page and nothing happened. Cause: two merge paths race (per-PR auto-merge train + UAT batch reconciler); each per-PR merge invalidates the batch, 30 generations today. Filed PAN-4970 (needs-handoff, TENET-10 merge machinery); route through a supervised handoff when a slot frees. Nothing was lost: per-PR train merged #4966/#4969.

- 2026-11-03 operator put PAN-4970 (dual merge paths) into the pipeline via pan start, overriding the TENET-10 handoff routing for this issue.

- 2026-11-04 PAN-4950 (W-CONN2) is held until the operator redeploys the connect Worker for PAN-4948 (W-DIR1): the PRD says W-CONN2 needs W-DIR1 'and its deploy'. All its other deps (W-CONN1 PAN-4949, W-MCP1) are merged.

## 2026-11-04 — PAN-4993: convergence gate withheld review feedback after an approval

- PAN-4947 (#4990) was approved twice; a conflict-repair merge brought in PAN-4951's ConnectBotDialog, and the next review blocked with 2 findings. `pan specialists done` printed "Review loop not converging (cycle counts: 0 → 0 → 2)" and sent needs-you instead of messaging the agent, so it idled 25+ min. Evidence: no `feedback.delivered` kind=review in `.overdeck/pipeline.jsonl`; the reason is in the review agent's transcript tool result.
- Cause: `evaluateReviewConvergence` (`src/lib/cloister/review-convergence.ts`) judges the whole series; the reversal rule fires on 0 → 2. A 0-blocker round is a converged loop, so blockers after it start a new episode. Filed PAN-4993 and launched a supervised handoff (conv 3601, worktree ~/Projects/hoff-pan-4993) because it is review-gate machinery (TENET-10).
- Instance recovery: `pan tell` re-delivered the feedback-file path. Learning: when an agent idles on CHANGES_REQUESTED, check the reviewer's `specialists done` output for "[feedback-target]" before assuming delivery failed.
- `pan handoff self` fails in conv-flywheel ("Could not determine the current conversation"); pass the conversation id (3399) instead.
- Landed 2026-11-04: PR #4994 merged. `evaluateReviewConvergence` now judges only the rounds after the last 0-blocker round; the operator message still shows the full series.
- Learning: a handoff worktree must not run `pan review request` right after `gh pr create`. The PR-opened webhook already adopts the branch, and the request races it: verification merged main into the half-adopted workspace and adoption refused with `workspace-head-mismatch` (false needs-you; self-healed when verification passed and pushed). Filed PAN-4995.

## 2026-11-04 — Phone app store setup released; connect Worker deployed

- Operator released PAN-4841 (store, Firebase, APNs, directory setup) to the pipeline, overriding the earlier "orchestrator-driven" hold. PAN-4842 (docs) is still held.
- The operator already has Apple Developer Program membership and a Google Play developer account. Mind Your Now (`~/Projects/myn`) is the reference setup for Firebase push, the Android upload keystore (`release-secrets/android/`) and signed builds. Overdeck gets its own Firebase project, never MYN's service account.
- Operator ran the connect and account Worker deploys (wrangler had been waiting on the D1 migration confirmation). That unblocked PAN-4950, which is started; PAN-4953/4954/4955 follow it.

## 2026-11-04 — Orchestrator directives after the overnight sweep

- Until PAN-4995 (PR adoption races `pan review request`) is fixed, handoff briefs must not run `pan review request` right after `gh pr create`. Opening the PR already triggers webhook adoption plus review; an immediate request-review starts verification mid-adoption and causes a false `workspace-head-mismatch` needs-you (seen on PAN-4993 / #4994). The PAN-4993 brief in this log prescribed exactly that order; don't copy it.
- PAN-4841 belongs to the Flywheel now; the orchestrator keeps only PAN-4842 (phone docs).
- Strike PRs (`pan strike`) bypass plan/review/test and wait for an operator merge; the merge train never schedules them. Five (#4678, #4679, #4698, #4701, #4707) sat green and unreviewed from Nov 1. Their issues were still open with no fix on main, so on the orchestrator's instruction they were updated with main and merged once fresh CI was green. Check `gh pr list --search "head:strike/"` each tick, because nothing else drains them.

## 2026-11-04 — Reload hold for the live three-machine Anywhere check

- From about 10:35Z the operator holds every `pan reload` of home while conv hoff-pan-4638-live runs PAN-4638 then PAN-4886 against build 65e3b1adf86 (Fly VM in pan-workspaces plus the Mac rig). A reload mid-run drops the links and lanes. Do not deploy until the operator says the VMs are torn down; a later entry here records the lift.
- Merged but held from deploy meanwhile: strike PRs #4678, #4679, #4698, #4707.

## 2026-11-04 — PAN-5003: merge door rebases away merge-main resolutions

- #4997 (PAN-4935) was approved, green and GitHub-CLEAN, but the automatic merge failed with "Rebase conflicts in .overdeck/context/codebase/architecture.md ... merge it by hand". Cause: conflict repair merges `main` into branches, while `src/lib/cloister/merge-rebase.ts` (line 246) runs a plain `git rebase origin/main` that replays the old commits and re-hits the conflict the merge commit had resolved. GitHub never shows CONFLICTING, so conflict repair never fires. Filed PAN-5003 (merge route, TENET-10, so it goes via handoff); the handoff is deferred until disk recovers above about 15 GB. Instance: hand squash-merged #4997.
- Recognize it: `merge.failed` with "an automatic merge is rebased by the server only" on a PR whose `mergeStateStatus` is CLEAN. Hand-merge with `gh pr merge --squash` while PAN-5003 is open.
- GitHub 5xx/GraphQL errors at about 10:15Z also swallowed a review verdict: the PAN-4956 reviewer's `pan admin specialists done review --status passed` failed twice on `gh pr review --approve`. The approval was for an older head and the PR had since conflicted, so the recovery was to tell the work agent to merge main and re-request review, not to replay the verdict. If this recurs, file a durable-verdict retry.

## 2026-11-04 — A reload hold given to one conversation doesn't hold (PAN-5007)

- Despite the operator's hold, session da0f6a07 (the PAN-5001 conversation) ran `pan reload` at 10:43Z and self-approved it; the dashboard restarted at 10:45Z onto e06356cb5ff. That shipped the four strike merges and PAN-4935, and also wiped PAN-4841's five in-memory secret requests just as the operator went looking for them. Filed PAN-5007 (operator-owned restart hold that every `pan reload`/`approve` must honor). The operator's hold still binds the Flywheel until they lift it.
- A dashboard restart drops every pending `request_secret`/link request (D-8). After any restart, check `GET /api/agent-requests` and tell the requesting agent to re-create its requests; an agent idle after `pan ask` won't notice on its own.
- Operator directions for secret cards: the small orange person-icon count badge in the header (left of the "Needs you · N" pill) opens the Decisions dropdown with one paste card per request.
- `pan close --force` refuses an open issue whose fix came from a strike PR ("reviewDecision: " empty). Close it with `gh issue close` and a comment naming the PR and live build.
- #4701 (PAN-4690) merged after handoff conv 3609 extracted the workspace stack spawn gate from spawn-prep.ts to clear the file-size guard.

## 2026-11-04 — PAN-5011: composer locked on every idle Herdr work agent

- Herdr reports `agent_status: done` for an agent that finished its turn and sits at its prompt. `nodeStatusFor` in `src/dashboard/server/routes/command-deck.ts` (around line 440) maps pane state `done` to `presence: 'ended'`, SessionPanel sets `sessionAlive` false, and `ComposerFooter.tsx:182` disables the composer. The operator could not type to PAN-4841 while it waited on them. Filed PAN-5011 and started it.
- Until it ships, relay operator answers to an idle agent with `pan tell`.
- PAN-4841 progress: A1-A4 and P1-P2 are done, connect healthz reports apns and fcm true, and the TestFlight build is running on the Mac rig. The agent did the console work itself; the operator signed in and accepted the agreements.

## 2026-11-04 — Reload hold lifted

- The operator lifted the live-check reload hold (Fly VMs destroyed; PAN-4638 passed, PAN-4886 not run). Normal deploys resumed.

## 2026-11-04 — PAN-5015: review verdicts lost on GitHub GraphQL errors (a class)

- PAN-4956 and PAN-4960 reviewers both APPROVED, but `pan admin specialists done` failed twice each on `gh pr review --approve` with "GraphQL: Something went wrong while executing your query". `src/lib/forge-transient.ts` `TRANSIENT_FORGE_ERROR` doesn't match that string, or gh's "non-200 OK status code: 502", so `done.ts` never deferred the verdict for deacon-lite to replay. Filed PAN-5015.
- Recovery: if the PR head still equals the reviewed head, re-run `pan admin specialists done review PAN-<n> --status passed --run-id <run>` from the workspace (done for PAN-4960). If the head moved, have the agent request a fresh review (PAN-4956, which also conflicted again).
- Reviewers' `pan tell flywheel-orchestrator` reported "orchestrator isn't running" during this window; the name lives in `roles/{plan,review,work,strike}.md`. PAN-4841's work agent reached this conversation with the same name, so delivery depends on context (likely sandbox). Watch for a second instance before filing.

## 2026-11-04 — PAN-5020: architecture.md's last-verified line conflicts every parallel PR

- About six conflict-repair rounds today came from one line: agents prepend their issue id to the trailing `<!-- last-verified: ... (PAN-..., ...) -->` line of `.overdeck/context/codebase/architecture.md`, so any two PRs touching the codebase map conflict. The role and skill text asks for a date only. Filed PAN-5020 (date-only line, explicit instruction, lint guard) and started it. Each instance otherwise costs a repair, a re-verify and a re-review, and can trip PAN-5003 at merge.

## 2026-11-04 — PAN-5036: auto-merge scheduler went silent for three ready PRs

- #5032, #5034 and #5035 were approved, green and CLEAN, yet the train showed `pending: []` and `notScheduled: []` for 40+ minutes. `listScheduleCandidates` (`src/dashboard/server/services/auto-merge-scheduler.ts`) builds candidates from `listRepoPullRequests`, which returns `[]` on a failed read and is TTL-cached. A failed or stale listing therefore looks like "nothing to schedule", with no skip reason and no log. Filed PAN-5036 (merge-train machinery, so it goes via handoff once disk allows). The cause is not fully confirmed: a failed listing versus a stale cache.
- Recognize it: approved, green, CLEAN PRs and an empty `notScheduled`. Merge through `POST /api/issues/<id>/merge` (the memory-sanctioned door), not `gh pr merge`. Both worked at once today.
- Correction to earlier entries: hand merges today used `gh pr merge --squash`. The operator's standing rule (memory `flywheel-may-merge-ready-prs`) is the Overdeck merge door, which runs the gate and post-merge lifecycle. Use the door unless it is the thing that's broken (PAN-5003 rebase failure).

## 2026-11-04 — pan reload builds origin/main HEAD, not the last CI-green commit

- With the newest main run in progress (e0f55929d29, PAN-5003) and the previous one green, `pan reload` built and deployed e0f55929d29. The memory note "reload ships CI-green origin/main" does not hold today. CI later passed, so no harm, but the deploy rule stands: when the newest main CI run is queued or in progress, wait for it before reloading. Don't count on reload to pick an older green commit.
- PAN-5003 (merge door no longer rebases branches that already merged main) and PAN-5036 (scheduler skip reasons) are live. Hand merges should become rare; watch `notScheduled` for real reasons now.

## 2026-11-04 — PAN-5042: the PR listing read flaps (the cause behind today's silent train stalls)

- With PAN-5036 live, `notScheduled` reports "PR listing unavailable: the forge read failed" for panopticon-cli, botland and orca, flapping every few minutes. `readRepoPullRequests` (`src/lib/overdeck/derived-issue-state.ts`) runs `gh pr list --state all --limit 100` with `statusCheckRollup`, which took 9.9 s by hand, against a 20 s timeout, and its `catch` logs nothing. Filed PAN-5042 (log the reason; split open and closed listing) and started it.
- Until it ships, an approved green PR that the train skips with that reason can go through the merge door (`POST /api/issues/<id>/merge`).

## 2026-11-04 — PAN-4927 epic (Overdeck MCP for agents and bots) complete

- All 29 work items (PAN-4930 to PAN-4958) merged, deployed in 4753858b36c and closed out; the epic is closed. The operator still owns publishing the integration packages to external registries (D-5).
- Today's substrate fixes from this run: PAN-4993 (convergence false positive), PAN-5003 (merge door re-rebase), PAN-5011 (composer lock on idle Herdr agents), PAN-5015 (lost verdicts on GraphQL errors), PAN-5020 (last-verified line conflicts), PAN-5036 (scheduler skip reasons), PAN-5042 (PR listing flaps). Open: PAN-5007 (operator restart hold), PAN-5054 (ACCEPTANCE.md union merge), PAN-5046 (phone link churn).

## 2026-11-06 resume after crash

- Session restored after an unexpected process end; cadence re-armed. PAN-5068, PAN-5074, PAN-5083, PAN-5084 had merged meanwhile; deployed build 228e16c09e0 (main CI green at 802f65e) and closed all four. PAN-5069, PAN-5061, PAN-5064 were deployed and closed before the crash (build 03cb283a2aa).
- Mistake to avoid: `gh issue list --search "<title words>" --limit 1` returned an old issue (PAN-4208), and `pan start` ran on it. Always start by the number `gh issue create` printed, never by a search.
- Disk: 2.0 GiB free after the reload build. Close-outs plus `docker image prune -a` / `docker volume prune` brought it to 7.5 GiB, still under the 10 GiB start floor. Big holders: ~/.overdeck/transcript-preservation 53G (never touch), ~/.overdeck/agents 26G (conv-* dirs 0.5-0.8G each), pnpm store 12G (v10 + v11; `pnpm` shim is broken under nvm Node 22, so `pnpm store prune` fails), ~/.cache/huggingface 9.5G, restic cache 5.2G (never). Operator decision needed for anything larger.
- 2026-11-06 disk drain root cause: a Lexerra gauntlet run (conv 3675, "juliet") created 31 lane folders in ~/Projects/lexerra-lanes in one morning (~45 GiB, ~1.4 GiB each) and reaped none; 24 of them were raw `git worktree add` from its native helper, not `pan lane`. Asking the owner via `pan tell` to reap freed 19 -> 60 GiB. The conversation-search index burst (embeddings.db 3.8 -> 4.08 GB) was a red herring; search was turned off briefly and back on. Filed PAN-5093 (low-disk alert) and PAN-5094 (lane disk floor + reaping). Lesson: when free disk drains with no Overdeck agent running, look at sibling conversations' lane/worktree folders first (`ls -lt ~/Projects/*-lanes`).

## 2026-11-10 v0.75.0 release
- Learning: `pan release stable` does not fill `changelog.mdx`; the RELEASE STEP comment at its top requires a dated `<Update>` block with every user-facing change since the previous tag. v0.75.0 was tagged with the block still "Unreleased" and only the Fable entry; fixed after the tag in b7194669aec. Before every release: list `git log --oneline v<prev>..HEAD --no-merges`, write the block, then tag.
- Learning: when `git push origin main` after `pan release` is rejected because main moved, merge (`git pull --no-rebase`), never rebase: the tag already points at the release commit. The push then needs OVERDECK_OPERATOR_PUSH=1 (package.json bumps).
- 2026-11-10 PAN-5112 (substrate): every merge sent a false "stopped responding" push because merge-agent paused + closed the work agent's terminal but left status running, and handleAgentCrash only skipped `stopped`. Fixed via supervised handoff (PR #5113): post-merge handoff records the agent stopped, and paused agents are never crash-counted. Verified live on the PAN-5108 merge: "was intentionally stopped, skipping restart" instead of "crashed (crash #1)".
- Learning: `pan handoff` needs the conversation named explicitly when run from a Flywheel shell (`pan handoff conv-flywheel …`), and it can exceed a 200 s timeout while still creating the conversation; check `/api/conversations` for the title instead of retrying.

## 2026-11-11 — split features: check every part before saying "ready"
- PAN-5069 (one-paste bot connect) was split into Parts A-D in `.pan/drafts/pan-5069.md`. Part A's PR #5080 carried the parent's id, so merging it closed PAN-5069 while Parts B, C and D (PAN-5070, 5071, 5072) stayed open and unplanned. A Nov 6 note then told the operator the flow was ready to test; Settings > Bots still showed the old Grok Bot snippet (`botSnippets.ts` reaches `['public']`).
- Rule: before telling the operator a feature is ready, read its PRD's part table and confirm every sibling issue is merged and deployed, then run the PRD's end-to-end check.
- Started PAN-5070 and PAN-5071 in parallel (PRD line 104). PAN-5072 waits for PAN-5070's `connectMessage`. PAN-5071 changes services/account: the Worker deploy after merge is the operator's.

## 2026-11-11 — operator pacing under memory pressure
- Operator order (via conv 3747, 08:00Z): start nothing new until memory PSI `some avg60` < 2 and disk >= 15 GB free; then at most four issues in flight, letting merges and close-outs free memory and disk before each start. Never pause or kill a mid-turn work agent. Stop workspace Docker stacks an agent does not need (`docker compose -p overdeck-feature-<id> stop`; the `dev` container only runs `sleep infinity`, the agent runs on the host).
- A planned issue deferred by the disk guard keeps retrying in deacon-lite and cannot be held with `pan pause` (PAN-5133). Held PAN-5122 and PAN-5123 with a `handoff.abandoned` journal entry; restart each with `pan start <id>` when the pacing rule allows.
- Re-homing an outside-branch PR: push its head to `feature/pan-<id>`, open a new PR, and close the old one; the PR webhook adopts it. A PR deleting tests of removed behavior fails test-skip and needs the operator's waiver (Flywheel identity is refused).
- Do not hand-merge while the merge train is rebasing: the pinned head moves and the merge route refuses. The train merges approved PRs itself.

## 2026-11-11 — reload refused: shim on the non-live generation (PAN-5139)
- Symptom: `pan reload` refuses with "Both dashboard deployment generations are held by hard occupants", and one occupant is a `.../generation-X/dist/cli/index.js` pid that keeps changing. That pid is the reload (or the approve loop) itself: `~/.overdeck/cli-bin/pan` points at the generation the live server is NOT on.
- Check: `head -2 ~/.overdeck/cli-bin/pan` vs the generation in `ps -o args= -p $(ss -ltnp | grep :3011 ...)`. Deploy by running the live generation's CLI directly: `node ~/.overdeck/deployments/dashboard/.pan-reload-generation-<live>/dist/cli/index.js reload`, and approve only after the log shows "Build complete".
- Cause: a launch from a non-live-generation process rewrites the shim to its own bundle (pan-cli-shim D-3). Filed PAN-5139.
- Handoff PRs have no work agent, so conflict repair escalates as `unreachable`; relay conflicts to the handoff conversation with `pan tell`. Check `git merge-tree` output before saying "changelog only".
- Workspace Docker stacks keep a 1.9 GB `container-node-modules` volume each, not counted in the workspace folder size; `docker compose -p overdeck-feature-<id> down -v` frees it for an issue that no longer needs its stack.

## 2026-11-11 — operator priority: PAN-5153, then PAN-5152, then PAN-5151
- Operator (via conv-20261111-9538): PAN-5153 (GitHub org acting identity) first, PAN-5152 (Jira tracker) second, PAN-5151 (permissionMode auto default) third, all ahead of the rest of the released list.
- Release is owned by conv-20261111-9538: the Flywheel does NOT run `pan release`. Tell that conversation the merge commit when PAN-5153 merges with main CI green, and when PAN-5152 merges; `pan reload` after each. Report any stall or park on these three to it in one message.
- PAN-5153 touches the agents runtime and merge routes; started with `pan start` on the operator's explicit order (TENET-10 bars only auto-starts).
- CI runner flake seen on PR #5150: "Temporary failure resolving 'azure.archive.ubuntu.com'" while installing Playwright browsers kills test shards in setup. Not a code failure: `gh run rerun <run> --failed` after the run completes.

## 2026-11-11 — 15:50Z memory spike: stack and gate rules (operator via conv 20261111-1250)
- Every workspace, adopted handoff PRs included, starts a Docker stack whose frontend dev server holds about 1.2 GB. Six at once plus gate runs (tsc, madge) and other hosts' jobs pushed mem PSI some avg60 to 66 with swap full.
- Rules: keep frontend/dev containers stopped for every workspace not in UAT or active browser use (`docker compose -p overdeck-feature-<id> stop frontend dev`); never start `pan reload` while quality gates run; start no new work while mem PSI some avg60 > 2; at most four issues in flight.
- Disk hold: no new workspaces or worktrees until the Fort 20 upload frees about 29 GB. Remove /home/eltmon/Projects/mobile-build-4 after the operator uploads the AAB; a verified copy of overdeck-1.0-4.aab is in the Flywheel scratchpad store-prep/android/.
- Re-requesting verification for several PRs at once runs their gates together; stagger them.

## 2026-11-11 — every release re-breaks every open PR's changelog (PAN-5137)
- Each `pan release` dates the Upcoming block, so every open PR that added an entry to it now conflicts in `changelog.mdx` (seen after v0.78.0 and again after v0.79.0, three PRs each time). Handoff PRs have no agent to repair it.
- Mechanical resolver: scratchpad `resolve-changelog.py <New|Improved|Fixed> <entry-file>` takes main's file and inserts the branch's entry in a fresh Upcoming block. Match blocks with `\n<Update label="v0`: the RELEASE STEP comment also contains `<Update label="vX.Y.Z"`.
- The class fix is PAN-5137 (one changelog file per PR, folded at release). It needs the operator's `released` label.
- Gate check before a reload: `pgrep -f 'vitest|tsc --noEmit|madge'` matches the checking shell's own command line, so a wait loop never sees "idle" (a reload went out at 18:57 after the loop timed out). Use the bracket form `pgrep -f '[v]itest|[t]sc --noEmit|[m]adge'`.
- The resolver now adds an entry into main's existing Upcoming block (under its section heading) and creates a new block only when main has none.

## 2026-11-14 merge train live batches

- PAN-5269 (substrate fix, merged 62955b549aa): a one-member batch whose feature already contained main fast-forwarded onto the feature head (`git merge --no-edit`), GitHub ran no `push` CI for the uat branch, and the 10-minute dissolve marked the project "no batch CI" for 24 h with a wrong "add uat/**" notice. Fix: batches always merge `--no-ff`; a fast-forward-head dissolve does not mark the project. Learning: the train's readiness clock is the PR's newest check completion, so a late push resets the 30-minute wait.
- PAN-5271 (filed, handoff running): review and CodeRabbit feedback skip a live handoff conversation because `feedback-target.ts` accepts only `role === 'work'`. Until it lands, relay handoff-PR feedback with `pan tell`.

## 2026-11-14 operator sequence: CLIProxy v8 (from conv 20261114-6808)

1. PAN-5282 (CLIProxy v8.0.71, v8-layout config) started by the Flywheel. Drive to merge, deploy once main CI is green, then confirm `~/.overdeck/bin/cliproxy` reports 8.0.71 and the management `auth-files` endpoint on 127.0.0.1:8317 returns 200.
2. Only after PAN-5282 merges: `pan unpause PAN-5278`, the agent runs `pan sync-main` and reads the revised .pan/drafts/pan-5278.md (item 1 retired: discard pre-pause cliproxy.ts config edits; keep bridge, pool, controller, route, panel). Drive PAN-5278 to merge.
3. When PAN-5282 is deployed and live CLIProxy is v8: `pan tell 20261114-6808` so it can sign the operator's Claude Max account in. Never do that login from the Flywheel.

## 2026-11-14 order book 2026-11-14-workflow-redesign-pan-5284 (epic PAN-5284, owner conv-20261113-6031)

Order: PAN-5281 and PAN-5287 S (no prereqs) first; then PAN-5288 A <- S+5281, PAN-5292 E <- S; PAN-5289 B <- S+A, PAN-5293 F <- E+A; PAN-5291 D1 <- A+B, PAN-5290 C <- B; PAN-5295 D2 <- C+D1, PAN-5294 G <- A+B+F. laneAConcurrency 2.
PRD D-15 rules (strict):
1. Never start planning a child until every prereq has merged on main. One child's planning+work per slot.
2. At most 2 of this book's work agents at once (PAN-5281 counts).
3. After each UI child (5289, 5293, 5291, 5290, 5295, 5294) merges and is reloaded, `pan tell conv-20261113-6031` and wait for its live check before starting the next UI child's work.
4. `pan start <id> --plan auto`; if finalize refuses "PRD draft too short", `pan plan finalize --no-prd`.

## 2026-11-14 learning: per-PR merges in quick succession can break main semantically

With batching paused (PAN-5269's 24 h mark), PAN-5281, PAN-5287, PAN-5282 and PAN-5283 merged one at a time within about 10 minutes, each green on its own. #5302 added an import of `needsYouRows` from FlywheelStatusPane, and #5304 removed that export, so main's frontend build broke (PAN-5306, fixed by strike). This is exactly what the merge train's combined CI exists to catch; when batching is paused, expect it.

## 2026-11-15 workflow redesign: B live-checked (conv-20261113-6031)

B (PAN-5289) live check produced PAN-5329 (B follow-up). PAN-5290 C prereqs now PAN-5289 + PAN-5329. GO given for PAN-5329 and PAN-5293 F in the two slots; PAN-5291 D1 starts when one slot frees. Ping conv-20261113-6031 after F merges and is live (rule 3).
- 2026-11-15 08:2x UTC: PAN-5329 live check PASSED; GO for PAN-5290 C, queued for the next free book slot (F and D1 hold both).
- 2026-11-15 10:3x UTC: D1 (PAN-5291) live check PASSED; PAN-5334 (D1 follow-up) started in the free slot; PAN-5290 C takes the next free slot (when F or 5334 merges).
- 2026-11-15 11:0x UTC: F (PAN-5293) live check PASSED; PAN-5290 C started in the free slot; PAN-5335 (F follow-up) runs in the slot PAN-5334 frees. Ping owner when PAN-5334 or C is live.
- 2026-11-15 11:3x UTC: PAN-5334 live check PASSED. PAN-5294 G started in the free slot (owner GO; files do not overlap PAN-5335). PAN-5335 held until owner says its PRD (with operator left-column tweaks) is final; it then takes the next free slot.
- 2026-11-15 11:5x UTC: PAN-5335 PRD final (owner); released to the next free book slot (C and G hold both). Operator approved the multi-conversation mockup; owner is writing a new child depending on PAN-5335 + PAN-5290.
- 2026-11-15 12:0x UTC: PAN-5335 PRD gained WI-9 (colored project marks), still final; next free slot. New last UI child PAN-5343 H (All projects deck), prereqs PAN-5335 + PAN-5290 + PAN-5295 + PAN-5294; D-15 live-check rule applies. Remaining order: 5335 (next slot), then D2 PAN-5295 (needs C), then H.
- 2026-11-15 ~12:02 UTC: the machine rebooted; book agents C (PAN-5290) and G (PAN-5294) lost their panes. Their worktrees kept the work (21 and 3 commits); `pan resume <id> --host --yes` restored both sessions. After a reboot, check every in-flight issue for a live pane before assuming it is working.
- 2026-11-15 13:3x UTC: owner archived 40 finished overdeck conversations (check former reporters with pan show). PAN-5349 (pan open / Open in Overdeck) added to the book, no prereqs, queued after PAN-5335. PAN-5342 (safe shutdown) must NOT start until its rewritten PRD is in the book.
- 2026-11-15 13:4x UTC: PAN-5342 (safe shutdown) PRD final, in the book, queued after PAN-5349. It touches the pre-tool hook, gate admission and a drain service (TENET-10 machinery), so it runs as a supervised handoff, not pan start. Its 4 live checkpoints are operator-only: no agent runs a real drain or reboot.
- 2026-11-15: after the 12:02 UTC reboot five work agents (5290, 5294, 5337, 5338, 5339) sat dead 1-2.5 h. Root cause (PAN-5354): deacon reconcileAgentLiveness detects dead agents but nothing restarts them (dead-agent handler and boot auto-resume deleted in PAN-3917; stall sweeper report-only and uncalled). Until PAN-5354 lands: after any reboot, run `pan recover --all` (or `pan resume <id> --host --yes` per in-flight issue) on the first tick.
- 2026-11-15 15:0x UTC: adopted from the dfai coordinator (conv-20261115-9179, operator request): PAN-5358, PAN-5359, PAN-5360 (memory relevance, per-turn injection, attribution/lint) and OKF-11 (okf publish, eltmon/okf). Watch to merge. OKF-11 starts now despite fitting after okf#6; flag only a hard dependency. Park any operator decision with a one-line question; operator checks back in a day or two.
- 2026-11-15 15:4x UTC: operator turned the merge train OFF for overdeck on purpose (projects.yaml merge_train: disabled) so each PR merges as soon as it is ready. Do not turn it back on; batches only apply to other projects until the operator says otherwise.
- 2026-11-15: with ~15 agents running, quality gates never go quiet, so deploy-after-ci's 30-minute 'gates clear' wait gave up twice (GATES-BUSY). Reloading while gates run is fine when MemAvailable is well above the rebuild's ~3-4 GB (deployed at 17.9 GB free without trouble). Deploy rule now: CI green + MemAvailable > ~14 GB, not 'no gates running'.
- 2026-11-15: the epic owner's D-12 real-GitHub test passed on 1e8dc3fd6db (editor bar Open PR -> Merge, Send through pipeline). PAN-5392/#5393 is the epic owner's docs-only pipeline probe; carry it to merge like any issue.
- 2026-11-16: v0.87.0 publish: contracts landed; core's publish step printed '+ @overdeck/core@0.87.0 ... being processed' but the version never appeared in the registry (not in .time 20+ min later); desktop failed ERR_STRING_TOO_LONG (515 MB tarball, onnxruntime via PAN-5358) and the GitHub Release job was skipped. Fix PAN-5424, then cut v0.87.1 and verify all three packages + the GitHub Release; if core 0.87.1 also vanishes after 'processing', check the npm account email for a rejection notice.
- 2026-11-16: PAN-5396 (free merged agents) confirmed working live: agent-pan-5432 was stopped by the post-merge lifecycle (markAgentStopped cause=system) right after #5433 merged, with no manual pan kill. v0.87.0/v0.87.1 lessons: npm can take ~25 min to list a published version; the release pack job runs the full suite, so a CI-only flake can block a release (rerun --failed is the right first move, then fix the flake).
- 2026-11-17: v0.88.0 released (Semgrep gate, ci-setup, dashboard Semgrep settings, pan computer); clean npx install verified. npm took ~55 min to list @overdeck/core (registry time 00:33Z vs publish ~23:40Z); contracts/desktop list within minutes. The PAN-4294 billing changelog entry is held in .pan/notes/held-changelog/pan-4294.md until the operator deploys services/account + services/connect; restore it to changelog.d/ for the release after that deploy.

- 2026-11-17: disk hit 99% (9.6 GB free). Worktrees were not the hog: removing 3 merged handoff worktrees freed only 1.4 GB, because bun hardlinks node_modules. `pan sync` backups were the leak: 101 copies of about 92 MB each in ~/.overdeck/backups, never pruned. `pan backup clean --keep 10` freed about 8 GB. Filed and launched PAN-5484 (prune after each sync, and count only timestamp dirs). ~/.overdeck/agents is 45 GB of codex transcripts; never touch it.
- 2026-11-17: the docs-overhaul book 2026-11-17-docs-overhaul-pan-5467 (epic PAN-5467) has lanes A and B, with Lane A concurrency 1. Run one item from each lane, keeping the 2-agent book cap. Docs PRs need no UI live check; the owner spot-checks docs.overdeck.ai after merges.
- 2026-11-17 12:40: PAN-5484 and PAN-5469 finished planning but no work agent started. Cause for 5484 (confirmed in lifecycle.log and pipeline.jsonl): the post-planning handoff does not carry the `--host` override, so the stack-health gate refused a workspace that has no stack. For 5469, no handoff was attempted after the CLI finalize timed out (unconfirmed). Filed PAN-5498 and routed it through a supervised handoff in hoff-pan-5498 (TENET-10). Until it lands, run `pan start <id> --host --yes` by hand once planning finalizes; that works at once.

## 2026-11-18: three substrate gaps found while draining the docs book

- PAN-5516: `pan conversations resume` always fails locally with `Missing origin`. The resume route checks Origin and does not exempt the CLI's internal token. Resume a conversation by POSTing to `/api/conversations/<stored name>/resume` with the signed cookie and an Origin header until it lands. The stored name has no `conv-` prefix (for example `20261117-32dc`). Handoff conv 4009.
- PAN-5519: after a dashboard reload, a review convoy relaunched reviewers into the saved, already-approved run `agent-pan-5483-review-a7a87747`, so they reviewed an old head. `resolveReviewParentRunState` (review-rounds.ts:98) trusts the saved run id. A verdict from such a run cannot unblock the merge, so wait for the real re-review on the current head.
- PAN-5520: quality-gate admission holds every gate with no bound while CPU PSI some avg10 is at or above 25 (quality-gate-admission.ts:46, 860). The operator's dfai ffmpeg highlight recording plus DF and OBS held PSI near 30 and froze the pipeline for 45+ minutes. Memory has a head bypass (PAN-5285); CPU does not. This is the operator's own load, so never stop it. Report it as needs-you.

## 2026-11-18: handoff PR steps must not run `pan workspace create`

My handoff briefs told the agent to run `pan workspace create PAN-<n>` before `pan review request`. That builds a pipeline workspace without the PR-adoption journal entry `workspace.adopted`, so verification runs the xBRIEF checklist check and fails with `incomplete-plan-items` (PAN-5498 at 15:49Z). The checklist exemption for a PR with no xBRIEF depends on that entry (`src/lib/cloister/adopted-plan-checklist.ts`:26, PAN-4786). Correct handoff PR steps: push, open the PR, `git switch --detach` in the handoff worktree, then `pan review request PAN-<n>` from the main checkout. Review request adopts the branch and journals the adoption. If an xBRIEF was already finalized, never edit it after finalize: plan-integrity fails on any change beyond lifecycle status fields (PAN-5516).

- 2026-11-18 (0.89.1 release): a release.yml job can fail on a GitHub artifact-download flake (bare-host-macos "Artifact download failed after 5 retries"), which skips the npm job; `gh run rerun <id> --failed` reuses the built artifacts and publishes. After publish, `registry.npmjs.org/@overdeck/core/<ver>` can return 200 while the tarball `/-/core-<ver>.tgz` still 404s for a few minutes, so a clean npx check must wait on the .tgz URL, not the version URL.

## 2026-11-23 order book 2026-11-23-money-phases-1-3 (project mind-your-now, epic MIN-1143)

Started 03:12Z by the operator from /home/eltmon/Projects/myn (run MYN pan commands there). Tracker Linear (team MIN), forge GitLab (use glab, not gh). Epic MIN-1143 is a container: never pick it up or close it. PRDs: /home/eltmon/Projects/myn/infra/.pan/drafts/min-11xx.md; min-1143.md holds the shared rules.
Order: lane A MIN-1144 then MIN-1145; lane B MIN-1146, 1147, 1148, 1149, 1150, 1151. The book's prereqs are empty (the dashboard refused the write without operator auth), so these rules live only here and in Linear "blocked by":
1. Do not start MIN-1147 until BOTH MIN-1146 and MIN-1144 have merged (every repo's MR).
2. Do not start MIN-1150 until MIN-1145 and MIN-1148 have merged.
Known substrate bug at book start: the post-planning hand-off to the work agent fails for MYN with "Invalid COMPOSE_PROJECT_NAME ... expected overdeck-feature-min-<n>" (spawn-helpers.ts:284-290 hardcodes the overdeck- prefix instead of calling requireComposeProjectNameForWorkspace in src/lib/workspace/stack-health.ts). Workaround that worked twice: once the issue reads "planned", run `pan start <id>` again from /home/eltmon/Projects/myn.
- 2026-11-23 03:2x UTC: the epic's issue map (min-1143.md §10) makes the whole book merge-serial: MIN-1145 <- MIN-1144 (same scheduler file); MIN-1147 <- MIN-1146 + MIN-1144; MIN-1148 <- MIN-1147; MIN-1149 <- MIN-1148; MIN-1150 <- MIN-1148 + MIN-1145; MIN-1151 <- MIN-1149. Start each only after its prereqs' GitLab MRs merged in every repo (glab). All items are assigned to the operator in Linear (author gate passes). Do not run pan reload for MYN merges.
- Confirmed cause of the MYN hand-off failure: the dashboard start route (spawn-helpers.ts:285, PAN-2147) validates against a hardcoded overdeck- name; the CLI `pan start` calls spawnAgent in-process (start.ts:1015) and never reaches that check, which is why the retry works. Filed PAN-5600 (handoff conv 4057, worktree ~/Projects/hoff-pan-5600). PAN-2423's docker.ts site is already on the canonical resolver.
- Filed PAN-5601: startFlywheelRun (src/cli/commands/flywheel.ts:73-80) swallows FlywheelAlreadyRunning, so `pan orders start` and the dashboard orders Start drop the book when a Flywheel conversation exists (handoff conv 4058, worktree ~/Projects/hoff-pan-5601). PAN-5597 edits routes/orders.ts in parallel.
- `pan handoff self` from the Flywheel conversation fails with "Could not determine the current conversation"; pass the Flywheel's conversation id (4053) instead. File it if it recurs.

- 2026-11-23 05:40Z: PAN-5600/5601 handoffs committed their fixes locally but stopped without pushing: Claude Code killed their background typecheck/lint runs during the 03:45Z low-memory episode, and both agents waited instead of retrying. After a memory-pressure episode, check every handoff worktree for `ahead N` commits with no PR and nudge it to re-run gates and open the PR.
- PR #5607 (PAN-5598) `mobile-android` red at 05:29Z: Robolectric `PushHandlerTest`/`PushNoticeTest` classMethod failed with an AssertionError at MavenArtifactFetcher.java:129, i.e. the android-all jar download failed. The PR touches no Android code, so it's a CI network flake; rerun the failed job once. If it recurs on another PR, file the class (cache or pre-fetch the Robolectric android-all jar in CI).
- 2026-11-23 06:10Z: MIN-1144 and MIN-1146 reviews APPROVED at ~04:24Z, but neither verdict was recorded. `pan admin specialists done review` resolves the forge from the workspace root's `origin` (`forgeForWorkspace`, src/cli/commands/specialists/done.ts:93); a polyrepo wrapper root has no remote, so it fell back to GitHub. Filed PAN-5614 (handoff conv 20261123-b713, worktree ~/Projects/hoff-pan-5614). After it deploys, re-record both verdicts (the review reports are in each workspace's .pan/review/<run-id>/review.md). The agents' escalations were lost too, because roles/*.md tell them to `pan tell flywheel-orchestrator`, a dead name (the Flywheel is conv-flywheel); filed PAN-5615. Watch signal: `verification.passed` followed by no review outcome for over 30 minutes means read the review transcript tail.
- 2026-11-23 08:45Z: Handoff PRs (no xBRIEF) can stall in review indefinitely. PAN-5601's review never dispatched after verification passed at 06:01Z. Every resume or redispatch logged `Background pipeline failed: The required xBRIEF checklist … missing` (a work-agent guard, spawn.ts:670) only to dashboard.log; the journal showed just repeated `review.requested`. Separately, the adopted pipeline workspace stayed on the old head after the handoff pushed a conflict fix, so a fresh request failed `git push` (non-fast-forward). Filed PAN-5619 (handoff conv 20261123-460d, worktree ~/Projects/hoff-pan-5619). One-time unblock: fast-forwarded the clean `workspaces/feature-pan-5601` to the PR head and re-requested review. Watch signal: `review.requested` repeated without a verdict means grep dashboard.log for `Background pipeline failed for <ID>`.

- 2026-11-23 (tick 48): PAN-5614 verified live after deploy ca993508: `pan admin specialists done review MIN-1144/MIN-1146` posted approvals on backend!108, infra!19, backend!107, infra!18, docs!30. The dashboard read model still shows `prs: []` and `actualBranch: master` for MYN polyrepo issues (wrapper-blind read side), so MYN merge readiness must be checked with glab, not the resource-allocated view. MYN `auto_merge_default: hold` in projects.yaml: approved MIN items wait for an operator go.
- 2026-11-23 (tick 48): a `pan handoff` conversation (PAN-5619, conv 20261123-460d) ended its turn on "API Error: Connection lost mid-response" at 08:49Z and sat idle 7.5 hours; nothing watches handoff conversations for a dead turn. Check handoff transcripts' last record each tick until a watcher exists; a second occurrence is a class to file.
- 2026-11-23 (tick 70): gate admission starved again at 18:45Z with four Overdeck work agents (PAN-5604/5615/5617/5621) gating at once: MemAvailable ~10 GB, below hard reserve + footprint (~10.7 GB). Each Overdeck workspace's Vite frontend container holds ~1.4 GB; stopping the frontends of the three non-UI issues freed 2 GB and the queue moved. PAN-5621 is the root fix (in work). Until it lands, a memory-blocked queue with idle agents means: stop frontend containers of workspaces whose issue touches no UI.
- 2026-11-23 (tick 77): gate starvation recurred at 19:45Z (third time today, MemAvailable 8 GB, six memory-blocked gates). Cause class: every Overdeck workspace runs a ~1.3 GB Vite frontend container for the agent's whole life (PAN-5250), and nothing reclaims stacks under queue starvation (PAN-5623). Stopped the frontends of non-UI PAN-5637/5638 by hand; launched PAN-5623. PAN-5250 is the follow-on.
- 2026-11-23 (tick 104): PAN-5250's plan split the app-URL/browser wake into PAN-5649, which depends on PAN-5250's wake door. Until PAN-5649 ships, an idle-stopped workspace app returns 404. Sequencing rule: launch PAN-5649 with `pan start` as soon as PAN-5250 merges, ahead of other backlog picks.
- 2026-11-24 00:00Z (tick 112): operator authorized merging MIN-1144/MIN-1146. `POST /api/issues/MIN-1144/merge` failed in 50 s with "agent stopped before completing polyrepo rebases" while agent-min-1144 was alive on Herdr and finished the sync two minutes later. Root cause: merge-ops.ts:627 uses tmux-only `sessionExists` as an agent-liveness check (class: ~20 server/cloister sites). Filed PAN-5652, handed off (conv 4091, TENET-10). Workaround until it lands: have the work agent `pan sync-main` + push each member repo first, then call the merge route, which then skips the wait loop.
- 2026-11-24 00:40Z (tick 116): MIN-1144 and MIN-1146 merged (operator go) through `POST /api/issues/:id/merge` after each agent ran `pan sync-main` + push first (PAN-5652 workaround). Two more lessons: (1) the merge's api-build gate runs inside the workspace api container, so a container stopped for memory must be `docker start`ed first or the merge fails at api-build; (2) a `pan reload` mid-merge drops the HTTP call, the server resumes the merge (journal shows a second merge.attempted) and lands it, but writes no merge.completed, so check the forge (glab) instead of waiting on the journal. A stale pre-merge verification failure blocks close-out; `pan close --accept-verification` records the override.
- 2026-11-24 01:08Z (tick 119): host memory went critical (MemAvailable 5 GB, swap full, PSI full avg10 20%) and Claude Code reaped this loop's background tick timer. Load: MIN-1145's agent running Maven tests directly on the host (~4.3 GB across two JVMs, outside the admission queue, which only admits vitest/tsc), plus idle stacks (MIN-1147 api 2.1 GB while only planning; two Overdeck Vite frontends 2.8 GB). Stopping the idle containers restored 10 GB. Watch: if MYN Maven runs starve memory again, file "MYN quality-gate Maven runs bypass gate admission".

## 2026-11-25 fresh start after a reboot: what the old run left behind

- The host rebooted at 11:31Z (`uptime -s` prints local time, UTC-5). The operator clicked Start fresh; the new loop is conversation 4106. The previous loop (transcript `c6a51768-519a-471c-9fe8-ec7171b6d075`) had stopped ticking at 2026-11-24 07:55Z (tick 131): Claude Code killed its background `sleep` timer under memory pressure (second time, after tick 119), and nothing re-woke it for 27.5 hours. Filed PAN-5667 (deacon watchdog that re-sends `/pan-flywheel` to a stale idle loop; handoff conv 4108, worktree ~/Projects/hoff-pan-5667).
- A fresh start carries nothing from the old run: `pan flywheel status` showed `lastTick: null` and the page dropped the old needs-you rows (two MIN-1157 security decisions among them). Filed PAN-5666 (handoff conv 4107, worktree ~/Projects/hoff-pan-5666). Until it lands, a fresh loop's first tick must find the newest earlier transcript with `grep -l 'flywheel-tick:' ~/.claude/projects/-home-eltmon-Projects-overdeck/*.jsonl`, read its last tick marker and carry its needs-you items and in-flight list forward. After a reboot, prefer Resume over Start fresh: Resume keeps the run's context.
- Start fresh rendered the old transcript for a long time: the pane caches messages by the reused name `conv-flywheel` and never remounts. Filed PAN-5665 (UI only; started with `pan start --plan auto`).
- The 16 "Merged — Needs Close-Out" issues piled up only because the loop was dead. A plain `pan close <id> --force` after `pan reload` passed every DoD row; no close-out gate class here.
- MIN-1145 and MIN-1147: both reviews APPROVED, all MRs mergeable with no conflicts. Their work agents died at the reboot but were idle in review since 2026-11-24 08:00Z, so no resume is needed unless review feedback arrives. MYN holds approved merges for the operator's go.
- The active book hardening-20260729 (from July) has three open items (PAN-3290, PAN-3288, PAN-3297) with no `ready` label and no plan, so none is pickable. The operator decides whether to ready them or retire the book.
- 2026-11-25 13:4xZ: PAN-5665, PAN-5666 and PAN-5667 merged, deployed (47877d20) and closed out. The manual "grep the previous transcript" step above is obsolete: a fresh run reads the predecessor from `pan flywheel status --json` `.previousRun` (Orient step 1a), and the deacon watchdog (`watchFlywheelLoop`) re-sends `/pan-flywheel` to a loop idle with its last tick over 20 minutes old and resumes a loop that was running before a reboot. It never auto-resumes after a safe-shutdown drain (PAN-5671 adds the Flywheel to the drain's resume offer). Deliberate stops are still memory-only, so a dashboard restart can let the watchdog undo a pause made right after a reboot (PAN-5673).
- 2026-11-25: approved green Overdeck PRs are merged by the app/overdeck-agent auto-merge path one at a time, after main CI on the previous merge concludes; the Flywheel does not need to call the merge route.
- 2026-11-25 v0.92.0 release (operator-requested, cut by the Flywheel): local `pan release check` reported 20 test failures, all non-code: 11 passed alone with OVERDECK_AGENT_ID/OVERDECK_CONVERSATION/OVERDECK_HOST_TMUX* unset; 2 are in scripts/flaky-quarantine.txt (CI excludes them, local runs do not); 7 were this machine (DASHSCOPE_BASE_URL set, a local tsx install missing esm/api/index.mjs, the live conv-flywheel session visible to seed-workflow-fixture, a gitignored sync-sources/hooks/*.map read by agent-text-cli-verbs). With main CI green on the same code (only .pan/ changes after it), `--skip-tests` was justified. The npm job timed out at 20 min on @overdeck/desktop (core took ~20 min to list, desktop ~25); desktop became visible later, and `gh run rerun <id> --failed` then skipped the published packages and cut the GitHub Release. The "bin[overdeck-desktop] ... invalid and removed" npm warning also appeared for 0.91.0 and is harmless (bin is present on the registry). The local npm login is expired, so `npm stage list` cannot be checked from this machine.
- 2026-11-25 ~15:2xZ: PAN-5671 (#5675) and PAN-5673 (#5676) merged, deployed (3676ced4) and closed out; all five Flywheel fixes from this run are live. Two PRs that edit the same files and both go green separately must be re-verified after the first merges: have the second one's handoff merge main, run its gates and push, even when git merge-tree shows no textual conflict. `gh pr view --json statusCheckRollup` hides a re-run check behind its earlier completed run; when the merge route refuses with "CI checks still pending", read `repos/<o>/<r>/commits/<head>/check-runs` for `status != completed`.
- 2026-11-26: host memory went critical (swap full, mem PSI some avg10 82) while the operator streamed Dwarf Fortress + OBS + Ollama, and Claude Code killed the Flywheel's background tick timer. The three idle MYN workspace API containers (MIN-1142/1145/1147, all approved and waiting for a merge go) showed only ~1 GB each in `docker stats`, but `docker stop` on them freed ~20 GB (MemAvailable 11.5 -> 31.8 GB, PSI 82 -> 3). Rule: stop the API container of any MYN workspace that is approved and idle; `docker start` it again before its merge (the merge's api-build gate runs inside it). The PAN-5667 watchdog should re-send /pan-flywheel to this loop once its last tick is over 20 minutes old; that is its first live test.
- 2026-11-26 08:22Z: PAN-5667 verified live. After Claude Code killed the tick timer (memory pressure), deacon-lite logged `watchFlywheelLoop: sent /pan-flywheel to conv-flywheel — the loop was idle and its last tick (90) was 20 min old` (~/.overdeck/logs/deacon.log) and the loop resumed with no operator action. A killed timer no longer needs a needs-you item.

## 2026-11-30 — merge door moved to `pan merge <id>` (PAN-5717 / #5748)

The loopback `curl -X POST /api/issues/<id>/merge` recipe is dead: since #5748 the merge, approve, deep-wipe,
reset, abort, cleanup-workspace, update/install and shutdown routes run `rejectUnsafeDashboardMutationRequest`,
which needs a credential and does not exempt loopback (verified live: 401). Merge approved, green PRs with
`pan merge <id>` (posts through `callDashboard` with the internal token; refuses extra args and non-issue ids).
Also learned this run: `pan reload` restarts the supervisor itself since PAN-5729 (#5730 + #5736); no manual
`systemctl --user restart overdeck-supervisor.service` after deploys.

## 2026-12-01 — merge-route integrity chain (substrate fixes)

- PAN-5766 (#5770): verification failures that the background worker used to drop now reach the activity feed exactly once. The deacon patrol dedupes on the journal entry and keeps keys for 7 days.
- PAN-5771 (#5772): the merge route used to squash-merge **and stamp success statuses** on any post-rebase verification outcome except `failed` or `deferred` (so `error` and circuit-breaker `skipped` merged unverified code). It now merges only on an explicit `passed`. Automatic `error` retries show `queued` and are capped at 3. The `settleEndedRuns` sweep ends runs whose auto row stopped. Merged-elsewhere is detected by a typed `merged:true`, never by reason text.
- PAN-5773 (#5775): a manual merge verified the workspace HEAD but stamped and merged the PR head. `merge-target.ts` now resolves one SHA, and that SHA is the one CI-checked, verified, stamped and pinned. A moved head returns 409 with `WORKSPACE_REMEDY` text.
- PAN-5774 (#5777): every merge-route exit ends its run or hands it to a live owner (the manual queue at step `queued`, or a pending executor row), so the train board no longer shows stuck "merging" cars. A deferred automatic merge no longer keeps a queue entry, because the replay was an unpinned manual merge.
- Open: PAN-5776, a manual rebase pushes unreviewed local commits; dirty-tree and polyrepo re-check gaps.
- Learning: independent review (a throwaway worktree, mutation re-plants, file:line findings) caught a real defect in each of these PRs that the pipeline reviewer approved. For TENET-10 merge-route PRs, keep running it and hold auto-merge (`pan merge cancel <id>` every tick) until it approves. The pipeline re-arms auto-merge as soon as the PR goes green and approved.
- Learning: `merge-ops.ts` sits at its line ceiling (about 1832 of 1835). The next merge-route change has to move code into a module.

## 2026-12-01 (later): the merge-route chain is complete

- PAN-5776 (#5778): a manual merge requires workspace HEAD == pushed branch == gate head (`manualMergeStart`). The manual server rebase is pinned. `dirtyTreeRefusal` blocks local verification on a dirty tree.
- PAN-5780 (#5781): `agentPushRefusal` checks an agent's push after conflict resolution against the reviewed commits: same commits, reviewed files only, and drift only where main changed. In polyrepo, every repo is checked, and refused heads are reset with a lease. An inconclusive comparison also resets (fail-safe).
- PAN-5782 (#5785): records the reviewed heads of each polyrepo repo. PAN-5786 (#5788) moved that record into the server's `overdeck.db` (`review_run_records`) and made UAT batch promote read it. The 6 approved MYN issues were imported at deploy.
- Open: #5789 (three callers list GitLab MRs at the polyrepo wrapper root and silently get nothing), #5790 (a deterministic deacon-swarm test failure hidden by the flaky quarantine), and PAN-5696 (agents share one internal token, so the server-written record stops careless agents but not deliberate ones).
- Learning: on this chain the independent reviewer found a real defect in every PR the pipeline reviewer approved, including the polyrepo reset, a retry that undid a refusal, and UAT reading nothing. Keep it on every TENET-10 merge/review PR. The `#5778` start check also caught an unpushed commit on a pipeline workspace at merge time, which is the guard working as intended.

## 2026-12-01: no resume offer after an unclean reboot (PAN-5803)
- A global OOM at 19:00 forced a host reboot. Afterwards nothing offered to resume the agents or conversations. The PAN-5091/PAN-5342 offer lives in memory only (`backend-restart-recovery.ts` line 51) and is seeded only by a Herdr lost/restored edge or `pan shutdown`. `conversations.status` never ends on a reboot (2,543 stale `active` rows), so the status cannot say what was live either.
- Manual recovery: find the handoff conversations by cwd in overdeck.db, then run `pan conversations resume <name>` one at a time, checking `free -g` between resumes. Use `pan resume <issue>` for work agents.
- The operator wants the old boot dialog back: grouped by project, conversations included. Handoff conv 4201 builds a mockup first and waits for approval.

## 2026-12-01: MYN memory, idle-stop and polyrepo merges
- MYN workspace stacks run Spring Boot `api` dev servers of about 2-3.7 GB each. Overdeck's idle-stop (PAN-5250) covered only fe/frontend/dev by default, so nine MYN stacks used about 17 GB until stopped by hand. Fix: `mind-your-now.workspace.docker.idle_stop: {minutes: 15, services: [api, fe]}` in ~/.overdeck/projects.yaml (backup projects.yaml.bak-20261201-idlestop).
- Never stop workspace stacks with a manual `docker compose stop`. It is not journaled, so verification and merge do not restore the stack and they defer forever. Let idle-stop do it; it journals `stack.reclaimed`.
- Polyrepo merges behind main cannot finish: the door asks the agent to rebase, the git shim and the pre-rebase hook refuse (PAN-5815), and a dashboard restart drops the door's in-memory rebase wait. The MIN-1147 workaround (one-time authorization for /usr/bin/git rebase --no-verify, then re-review) cost a full review cycle.
- Overdeck bookkeeping commits on top of reviewed heads block the merge pin (PAN-5814). A slow dashboard makes `pan merge` and `pan plan done` print "fetch failed" while the server keeps going (PAN-5809). Follow the server-side outcome, not the CLI.
- Overdeck PRs auto-merge: an approved, green PR gets a `pending_auto_merges` row at approval time (overdeck.db) that fires about 5 minutes later through `auto-merge-executor.ts` → `triggerMerge`. The pipeline journal labels it `merge-button` either way. `pan merge cancel` works only inside that 5-minute window, and a 450 s tick can miss it. So a follow-up commit must be pushed BEFORE the review approves, or the PR merges without it (PAN-5698 on 2026-12-01: audit commit 8ec8f2f1 was left out and went in as a follow-up PR).

## 2026-12-02: housekeeping and the follow-up-PR gap
- Handoff successors are never archived on their own. After closing an issue, archive its handoff conversation (`POST /api/conversations/<name>/archive` with an Origin header, until PAN-5853 adds a CLI verb and does it at close-out). On 2026-12-02, 15 of the Flywheel's 21 successors were finished.
- A follow-up PR on an issue whose first PR merged never gets a pipeline review: the dispatcher sees the merged PR and skips (PAN-5851). Until that is fixed, have the handoff run an independent reviewer subagent that posts "Flywheel review:", then merge with `gh pr merge --squash --match-head-commit <reviewed head>`.
- Boot verification adoption re-enters the door on every restart for a stuck `dispatchOwed`. A repeating `review.requested source=verification-adoption` with no verdict means look at the dashboard log for the dispatch skip reason.

## 2026-12-02: order books stalled
- Books stalled because a dead book (hardening-20260729, 3 open July items) sat in the single "active" slot from August on, so Workflow redesign (PAN-5284) waited forever as "queued #2". This unbound loop also skipped Phase 1 step 3 (read the active book each tick) while it drained in-flight work. Every tick must run `pan orders list` and work the active book's next lane items.
- The pickup gate needs the `ready` label and a plan even for book members, since membership only replaces `released`. Book items without them never auto-pick; start them with `pan start --plan auto`.
- Disk: 48 `~/Projects/hoff-*` handoff worktrees held 25 GB. Remove a finished handoff's worktree at close-out (PAN-5853 automates this).

## 2026-12-03: night summary
- PAN-5815 (the door merges main into behind polyrepo members itself) went live at c364157 and ended the "merge one MYN hotfix, everyone else needs re-review" loop. MIN-1161 was the first run that used it (door-synced api and infra, then merged).
- Memory caused most of the night's stalls, through three Overdeck causes: workspace frontends restored on planning turns (PAN-5864); finished agents never stopped; and handoff worktrees never removed (PAN-5853). Manual relief that worked: stop finished agents (`pan kill`), and `docker stop` idle Overdeck workspace frontend/dev containers (host-side gates don't need them).
- Every MYN merge run needs the Overdeck deploy hold: a dashboard restart drops in-memory merge waits.
- The Claude Code usage-limit dialog blocked every agent until dismissed (PAN-5856, now fixed and live).

## 2026-12-03 learnings (day run)
- `pan reload` builds origin/main HEAD, not the last CI-green commit. Check that the newest `CI` run on main HEAD is `completed success` immediately before every reload. If main moved since the green run, wait for the new run. (On 2026-12-03 34864db shipped while its CI was still running; it was covered later by green 26efa4e.)
- Handoff PRs whose branch was checked out in the handoff worktree never get adopted by `pan review request`. A workspace made later with `pan workspace create` has no `workspace.adopted` entry, so it fails `incomplete-plan-items` (PAN-5932). For handoff PRs, the gate is an independent Agent review plus green CI, then `gh pr merge --squash --match-head-commit`. Never back-date a journal entry.
- Merge-door / security-boundary PRs: run the independent reviewer adversarially until it can't find a bypass. PAN-5814 took four rounds: submodule ignore=all, git-version staging differences, grafts/replace refs, symlinks and case at the instruction paths. The Unicode allowlist follow-up is PAN-5936.
- Give `pan handoff` the brief's ABSOLUTE path. A relative `.pan/handoff-brief.md` resolved to a stale July test brief in the primary checkout.
- A PR that conflicts with main gets no `pull_request` CI run at all. A review approval on a conflicting head is code-only; merge main in, then wait for CI.

## 2026-12-03 evening: stuck MYN issues (operator caught it)
- **Miss:** the operator found MIN-1169 still "In review" hours after its merge. I'd watched the merge records, not whether issues reached Done.
- **New per-tick check:** for every project, find issues whose PRs or MRs merged but whose tracker status isn't Done, or whose agents are paused 'awaiting close-out (verify on main)'. Root-cause and close them out.
- **Root causes found, five bugs filed:**
  - PAN-5963: stale merge set, so a repo added later is silently skipped.
  - PAN-5964: post-merge and DoD can't see GitLab merges with deleted source branches, or GitHub squash merges, for Linear-tracked polyrepo issues.
  - PAN-5965: MYN can't auto-merge at all, but the copy claims it can.
  - PAN-5966: train-off freezes stale UAT generations.
  - PAN-5967: out-of-band merges are never detected.
- **Nobody runs close-out automatically** for non-Overdeck projects (auto close-out was removed in PAN-3917). The Flywheel owns 'merged, not closed out' for every project, not just Overdeck.
- **Not a dry run:** `pan close --force` (even with --json) deletes the workspace when DoD passes. To see the DoD rows, use it only when closing is intended.
- 2026-12-03: always read a `pan handoff` launch's output. The PAN-5964 handoff silently failed ('Could not reach the Overdeck dashboard') during the 20:4xZ restart storm, and I didn't notice for about 3 hours.

## 2026-12-04 learnings
- A pipeline-started issue that touches merge machinery (PAN-5965, #6001) auto-merged on the pipeline reviewer's approval before any independent review: a hold loop (`pan merge cancel`) must start when the issue is LAUNCHED, not when its PR appears. Post-merge read of the routing diff found it behavior-preserving.
- Handoff PRs fixing two issues (#5991 closed PAN-5964 + PAN-5963): close-out can't see the second issue's fix (no PR on its own branch) even with --accept-merged; filed PAN-5999. GitHub closes the issue anyway.
- PAN-5966 deploy invalidated and cleaned the 3 stale MYN UAT batches on the first boot reconcile, exactly as the reviewer predicted (0 uat/* left locally or on origin).
- Private security findings go in ~/.overdeck/tmp/<issue>-private/, never in the public repo or a workspace path that isn't gitignored.

## 2026-12-05 learnings

- **PAN-5925 shipped (review start refused Overdeck's own bookkeeping).** PAN-6033's review sat 45 min after verification passed: `resumeAgent` wrote an uncommitted `resume` entry to `.pan/continues/<ID>.xbrief.json`, and the resumed dispatch and the deacon-lite retry both refused that dirt. The fix ignores exactly that one file, only for the in-process resumed dispatch or a deacon-lite request carrying the internal token. The first version was agent-selectable (a body `source`) and also skipped `.pan/specs`, which reviewers read from the working tree; the independent review caught both. Follow-up: PAN-6062 (recovery silently skips a tail left by an interrupted dispatch).
- **Large feature PRs with new privileged surface get an independent security read before merge.** PAN-6037's browser host passed pipeline review but ran a user-writable binary as root under `sudo pan browser setup` and installed a host-wide AppArmor glob. Hold the PR (merge-hold loop) as soon as it shows up, not when it is approved.
- **Background script trap:** `pgrep -f "pan reload"` inside a script whose own command line contains `pan reload` matches itself and waits forever. Match on an anchored process name or poll the health endpoint instead.

## 2026-12-05 learnings (afternoon)

- **Substrate fixes shipped today:** PAN-6068 (stuck `starting` launches and stale `running` rows now settle via deacon-lite `settleDeadAgentStates`; it cleared 17 stale rows on its first passes), PAN-6066 (the closed-issue reaper no longer blocks the deacon patrol, which had starved deferred-start retries such as PAN-6067's), PAN-5879 + PAN-5104 (the committed cost-hook bundle was stale since 2026-10-01, so no Claude Code cost was recorded from ~2026-09-19; rebuilt, insert-only DB path, and `lint:hook-bundles` now fails CI on a stale bundle), PAN-6073 (pan install/sync install a pinned, attested socat into `~/.overdeck/bin/isolation`; bubblewrap via the package manager only when isolation is in use).
- **Drain check gap closed:** "merged, needs close-out" must be read from the dashboard's `stateLabel` (`GET /api/issues/resource-allocated`, label contains "Needs Close-Out"), not from a state.json string. Four MYN agents sat idle holding work slots for two days because the old grep missed them, which deferred PAN-6067 behind the 8/10 work-agent guardrail.
- **Every tick also lists agents whose state says running/starting with no live pane**; until PAN-6068 deployed these never settled.
- **Large feature PRs that touch credentials, installs, sudo, server-spawned processes or agent-readable feeds get an independent security read and a merge hold before the pipeline approves.** Today that caught: account emails on the agent-readable read model (#6065), a root-run probe of a user-writable binary and a host-wide AppArmor glob (#6061), and an agent-selectable review bypass (#6063). The pipeline review alone approved all three.
- **Supply chain pattern for a binary Overdeck ships:** build workflow reviewed and merged first (PR A), tag pushed only at the reviewed merge commit, installer pins sha256 and the PR shows `gh attestation verify` against that commit (PR B). Release tags must never be picked up by updaters (the desktop canary channel took "first prerelease" until #6076 fixed it).
- **Handoff launch is slow and the CLI can exit before printing the conversation id;** never retry `pan handoff` for the same cwd without first checking `conversations where cwd like ...` (PAN-6087 filed; a retry spawned a duplicate in the PAN-6086 worktree).
- **GitHub Pages:** the repo needs Pages enabled with build_type=workflow; `configure-pages` with `enablement: true` cannot do it with GITHUB_TOKEN. Enabled 2026-12-05; the token spend report embed on overdeck.ai/docs works again.

## 2026-12-05 evening incident

- **A bulk `pan cost backfill --write` took the dashboard down for 28 minutes (17:49-18:17 UTC).** Per-row commits into overdeck.db (PAN-6109) made every boot slower than the watchdog's grace, so the supervisor kept restarting it and discarding the boot. Interrupting the backfill (SIGINT to the exact pid) fixed it with no manual restart. Lessons: never clear a bulk write against overdeck.db without checking it batches; while a dashboard is in a restart loop, find the new writer or CPU consumer first and let the watchdog recover it, do not add restarts; the 210 MB transcript parse of this conversation was a side effect, not the cause.
- **Agent isolation (PAN-5754) is live** since build a569f2e; first isolated launches (PAN-6070 reviewer, backlog sequencer) ran with no sandbox errors. Off switch: `agents.isolation.enabled: false`.

## 2026-12-05 ~19:45 UTC: operator reboot (NVIDIA drivers), resume checklist

- Held PRs were converted to DRAFT so the auto-merger can't merge them while the hold scripts are down: #6104 (PAN-6057, review fixes pending), #6105 (PAN-6044, review fixes pending), #6107 (PAN-6056, pipeline changes requested), #6108 (PAN-6058, delta check of 3da12233d pending). Mark ready (`gh pr ready <n>`) only when merging each, pinned to an independently reviewed head.
- Merged but not yet deployed: #6106 (PAN-6038, 103c9086a), #6122 (isolation hotfix PAN-6110, b3c35995a), #6097 (PAN-6070, 3f8d84639). After main CI on 3f8d84639 (or newer) is green: `pan reload`, `pan restart approve`, verify buildCommit contains 3f8d84639, then `pan close PAN-6038 --force`, `pan close PAN-6110 --force --accept-review`, `pan close PAN-6070 --force`.
- After the deploy: `pan start` PAN-6109, PAN-6118, PAN-6126 (workspace creation was blocked by the isolation regression).
- Isolation stopgap: `agents.isolation.enabled: false` in ~/.overdeck/config.yaml (backup in the Flywheel scratchpad). Turn it back on after the deploy once agent-pan-6038-review, agent-pan-6056-review and agent-pan-6058-review are no longer running with the old policy (a reboot ends them). Check for a 0-byte 0444 /home/eltmon/Projects/overdeck/.git/config.lock after boot and remove it if present (the watcher dies with the reboot).

## 2026-12-05 evening: post-reboot learnings

- Never `git pull --no-rebase` on main to push a state-file commit. It made merge commit 2bcd4f8 that put the real main line (3f8d84639, green CI) on the second parent, and the close-out gate's `--first-parent` walk then refused PAN-6038 ("0 newest default-branch commits"). Instead: `git fetch && git merge --ff-only origin/main` BEFORE committing, then push; if the push races, fetch, `git reset --soft origin/main`, re-commit, push. Gate fragility filed as PAN-6127.
- Converting held PRs to draft is a hold that survives reboots (merge-gate.ts refuses drafts), and the pipeline still reviews drafts. Mark ready only when merging pinned.
- The isolation hotfix (PAN-6110, #6122) is live in build 3eb58fb56; workspace creation verified working (PAN-6109/6118/6126 workspaces created). Isolation is back on (stopgap removed from ~/.overdeck/config.yaml).

## 2026-12-05 ~21:25 UTC: handoff to a fresh Flywheel conversation (resume notes)

Why: the old conv-flywheel transcript reached 222 MB. The dashboard re-parses a changed transcript in full for every viewer (shared-transcript-parser.ts), 2-3 s per parse, and that kept it failing health checks in a watchdog restart loop (~20:20-21:20 UTC). Fix tracked in PAN-6128. Hand the Flywheel off before its transcript passes ~100 MB.

Operator decisions today (binding):
- Agent isolation is OFF (`agents.isolation.enabled: false` in ~/.overdeck/config.yaml) until PAN-6132's zero-operator-prompt end-to-end test passes. Memory: isolation-off-until-zero-operator-prompts. If a sandboxed agent hits a wall, do the git step yourself (host) and file it; never send the operator git chores.
- Never run the cost backfill until PAN-6109 merges and deploys.
- Paid CI runners: not now; land PAN-6111..6114 first.

Deployment state:
- Live dashboard = build 3eb58fb56 (generation-b). I rolled back from 6971783f5 (PAN-6057) during the outage by editing `current`, the npm-global `@overdeck/core` link, `~/.overdeck/cli-bin/pan` and `~/.overdeck/active-dashboard-bundle.json` (backups in the old Flywheel scratchpad). PAN-6057 was NOT the cause. Roll forward with a normal `pan reload` once main CI is green and the dashboard is calm; reload rewrites all four pointers. Then close PAN-6057 (`pan close PAN-6057 --force`) and retry `pan close PAN-6038 --force` (refused earlier because of merge commit 2bcd4f8; PAN-6127).
- A placeholder watcher (unlock-placeholder.sh) may still run; it only removes a 0-byte 0444 .git/config.lock and can be left to expire.

Held PRs (DRAFT = hold; mark ready only when merging pinned to an independently reviewed head with `gh pr ready <n>` then `gh pr merge <n> --squash --match-head-commit <sha>`):
- #6108 PAN-6058: independently approved at 6354220e3; conflicted after PAN-6057 merged; agent merged main (head 73e78062f, re-verified). Needs only a delta check of the conflict resolution, then merge pinned.
- #6105 PAN-6044: independent review CHANGES_REQUESTED (cert trust bound to Node probe not Chromium; profile cleanup deletes on lookup error; trust request must carry fingerprint; bound probe cache). Agent pushed 6c6557c5 (merge of main) — check the fixes are in, delta-review, then merge pinned.
- #6107 PAN-6056: pipeline review in progress; needs an independent security read (schema change + Usage page) before merge.
- Merge-script lesson: a pinned merge can fail with CONFLICTING after `gh pr ready`; put the PR back to draft immediately if the merge does not land.

In flight: PAN-6109 work agent running (planned, branch upstream fixed by hand). PAN-6118 plan finished, needs finalize/work start (`pan start PAN-6118` if not started). PAN-6126, PAN-6130 planning. MIN-1211: Flywheel pushed its three branches; agent told to close items and pan done. Nine workspaces had upstream=origin/main; fixed by hand; root cause PAN-6134.

Filed today, not yet started: PAN-6111..6117 (CI/verification speed), PAN-6119, 6120, 6123, 6124, 6125, 6127, 6128 (priority), 6129, 6131, 6132, 6134.

## 2026-12-05 ~21:37 UTC: the outage's real cause (PAN-6136)

- The 20:20-21:37 UTC dashboard restart loop was NOT the transcript re-parse (PAN-6128). `/api/health` hung because the PAN-5754 isolation peer rule scans every live isolation root's process tree (task children + every fd readlink, ~10k fs ops) once per credential-less loopback connection, on the 4-thread libuv pool. Watchdog probes and agent hooks arrive faster than it drains. Credentialed browser requests kept working, which is why it looked "alive but slow".
- It ran with `agents.isolation.enabled: false`, because records of agents launched while isolation was on stay in `~/.overdeck/isolation/roots/` while those agents live. Mitigation: moved them to `~/.overdeck/isolation/roots-parked-20261205/`; health recovered on the next probe. Fix in flight: PAN-6136.
- Diagnosis recipe for "listening but health times out": `kill -USR1 <pid>` opens the inspector; wrap the server's `request` listener to see which URLs never finish; `process.getActiveResourcesInfo()` shows a pending fs queue. A request that never finishes while others answer means a per-request await, not a blocked event loop.

## 2026-12-05 ~23:00 UTC: slowness, false Needs-you, slow spawn gate

- **Slowness root cause (PAN-6151):** a live profile showed ~50% of the dashboard main thread in `child_process.spawn`, mostly `readBranchWithGit` (3 git spawns per issue) called per issue by the health sampler (`specialistLifecycles`, every 15 s) and the metrics route. The same cost keeps the spawn gate in "System health is still measuring" for ~14 min after each restart, which is why every post-planning work start today waited 15-45 min. Deferred starts do retry by themselves; `pan start <id>` once health is fresh is the shortcut.
- **False "waiting for your answer" (PAN-6144):** a planner that finalizes its own plan stays alive by design (skipKill, PAN-3338) and the PAN-2765 turn-ended detector flags it. Until the fix lands: `pan kill planning-pan-<id> --force` (the planning agent id, never the bare issue id, which stops the work agent too).
- `pan start` can take more than 4 minutes under load (workspace setup). Run it in the background instead of with a short timeout; a timeout kill can leave the issue labeled `planning` with no workspace.

## 2026-12-06 overnight: deploys, classes found, weekly limit

- **Spawn storm** fixed in two rounds (PAN-6151 #6167, PAN-6174). Event-loop p99 fell from 0.6-2.5 s to 0.14-0.28 s. The event-loop monitor line now names the top spawn callers. Next hotspot: conversation Changes, `git diff-tree` in `listCommitFiles`, about 380 a minute. PAN-6022 carries that constraint.
- **Deploy sequencing:** every merge cancels main's in-progress CI. Hold approved merges until the current main run completes, deploy, then merge. Otherwise deploys starve. Before approving a `pan reload` restart, check that the built commit differs from the green one only by `.pan` bookkeeping.
- **Pipeline-approved does not mean issue complete:** PAN-6151's plan dropped scope added in an issue comment while planning ran. Have an independent review compare the diff with the issue's full scope for high-blast-radius work.
- **Old-policy sandboxes (launched before PAN-6110)** recreate a 0-byte read-only `.git/config.lock` and leave root placeholder files (PAN-6162). Remove the lock (literal path), exclude the placeholders in the worktree's `info/overdeck-exclude`, and resume the agent with isolation off (`pan kill agent-<id>`, then `pan resume <id>`).
- **Verification keeps a stale failed check_run** after a green re-run (PAN-6178, pipeline machinery, needs a supervised handoff). Close out with `--accept-verification`, citing the green check runs.
- **Desktop CSP e2e (PAN-6182)** failed on 2 of 3 main runs. Re-run before believing it.
- **Claude weekly limit** hit at 2026-12-06 04:55 UTC; resets 2026-12-08 19:00 UTC. The usage-limit hold auto-resumes blocked agents. Switching them to another provider is the operator's call.

## 2026-12-06 morning: running on GPT/Codex while Claude is weekly-limited

- **Move blocked agents to GPT.** Work agents blocked by the Claude weekly limit move to GPT with `pan kill agent-<id>` then `pan start <id> --model gpt-5.6-sol --harness codex --fresh`. They restart from their committed code and xBRIEF checklist. Reviewers on `claude-opus-5-5` kept running through the limit, so some Claude capacity remained in the pool.
- **Review verdicts do not reach Codex agents (PAN-6190).** This happened 4 times: PAN-6022, PAN-6039, PAN-6134 and PAN-4593. After every `review.verdict CHANGES_REQUESTED` on a Codex agent, relay the review.md path and findings with `pan tell`. It also helps to tell the agent to run `pan review request` after pushing.
- **Codex push approvals (PAN-5567).** A Codex agent may stop and ask for approval to push its own feature branch. Approve it once with `pan tell`, scoped to that branch.
- **Plan critic must be cross-family.** A GPT planner with the default `roles.plan.sub.critic.model: gpt-6-sol` blocks finalize. To finalize a GPT plan, set the critic to `claude-opus-5-5` for the duration, then restore `gpt-6-sol`. Expect thorough critics to run past the 540 s cap and retry once.

- 2026-12-06 (Flywheel): merged #6207 (PAN-6202) while 6 checks were still IN_PROGRESS on its post-review head. The pre-merge check printed `notgreen=6`, but the merge was chained with `&&` on `gh pr view`'s exit status instead of on the count, so it ran anyway. Branch protection did not block it. Rule: gate a merge on the parsed count (`[ "$n" = 0 ] && gh pr merge …`), never on a command's exit code. Re-check checks after every approval, because review fixes push a new head with fresh CI.
- 2026-12-07 (Flywheel): two browser-book PRs, #6265 (PAN-6045) and #6275 (PAN-6049), failed CI on tests/unit/telemetry-docs.test.ts after adding telemetry events in packages/contracts/src/telemetry.ts without updating the telemetry docs. Agents run only the tests they touched, so this test never ran locally. When a PR touches telemetry.ts, tell the agent up front to run that test. If it happens a third time, file a gate change that runs it whenever telemetry.ts changes.
- 2026-12-07 (Flywheel): main went red when two PRs that merged in sequence (PAN-6237 added tests calling grokBotMcpJson, PAN-6236 removed that helper) each passed CI alone. The fix was a two-line test hotfix (#6267). Back-to-back merges from one lead conversation can clash this way; watch main CI after a burst of merges from one stream.
- 2026-12-07 (Flywheel, operator: "a lot of stuff saying Needs You that doesn't actually need me"): 8 of the 10 Needs-you rows on the home page were this loop's own tick-marker items. Two were wrong: the "permission prompt" rows for conv-20261206-acf5 and conv-20261114-5931 were really the weekly usage-limit menu, which the dashboard already lists on its own. A third row was a fragment, because a `;` inside parentheses split one item in two. The rest were long-stale asks the operator had not acted on for a day. Rules: (1) put an item in needs-you only if it blocks work this loop is driving right now; (2) confirm the block type from /api/conversations/pending-input or the pane before naming it; (3) never use `;` inside an item, since it is the item separator; (4) don't repeat things the dashboard already surfaces by itself (usage-limit and AUQ rows); (5) drop an item the operator has left alone for a day, and record it in .pan/parked.md instead.

## 2026-12-07: unsure liveness probes on start paths (PAN-6320)

- PAN-6315's post-planning auto-start was blocked: `work-agent-lifecycle.ts:103` counts an indeterminate `isAlive` as live, so `canStartFresh` was false, and planning-promotion never retries a 409. A manual `pan start` worked a minute later. This is the same class as PAN-6316 (planning status route). Filed PAN-6320 with the label needs-handoff (agents runtime, TENET-10). Hand it off after PAN-6316 merges, so it can reuse that helper.
- Until then, if a planned issue has no work agent, check `agent-<id>/lifecycle.log` for `agent.start_blocked` and re-run `pan start <id>`.

## 2026-12-08: project key renamed panopticon-cli → overdeck

- `pan project rename-key panopticon-cli overdeck` ran at 04:34 UTC (dashboard stopped with `pan down --skip-traefik`, then `pan up`). Use `--project overdeck` for order books and every other project-scoped verb. The old key reports "Unknown project".

## 2026-12-08: an idle stop must use phase=stopping

- The Deacon's Flywheel watchdog (`src/lib/cloister/flywheel-watchdog.ts:284,319`) stands down only after a tick with `phase=stopping`. A loop that stops "idle — nothing pickable" with `phase=idle` gets `/pan-flywheel` re-sent every 20 minutes for ever. When the pipeline is idle and the loop stops, end with `phase=stopping` (keep `needs-you=pipeline idle — nothing pickable`). The skill text's Phase 2 ("say so with phase=idle and stop the loop") contradicts this.

- 2026-12-09 PAN-6356: the work agent died at launch. Planning finalized at 22:47:34 UTC and spawned `pan start --local`, but the dashboard restarted for the PAN-6352 deploy at 22:47:33-39. The launcher pinned a session, then no transcript appeared, and Herdr had no pane. Hypothesis: a deploy restart that lands at the same moment as a planning→work handoff kills the in-flight spawn. A plain `pan start` recovered it. If it happens again, file it as a class: reload should wait for in-flight spawns, or the handoff should retry.

- 2026-12-09 PAN-6231: the audit agent replied "Close it" at 22:56 UTC, but I didn't see it for about 3 hours. A reply to a `pan tell` question comes back in the other conversation's own transcript, not in this one. When I'm waiting on a reply, read the other conversation's transcript tail every tick. An audit issue whose fixes shipped as separate PRs needs the `--accept-review/tests/verification/merged/post-merge` overrides on `pan close`.

## 2026-12-10 — merging main into an approved PR re-opens review (PAN-6382, #6391)

- A test fixture date expired on main (`src/lib/currency/__tests__/display.test.ts`, rate cached 2026-12-03, freshness 7 days) and failed every CI run from 2026-12-10. Fixed by pinning `Date` with fake timers (#6392). Dated fixtures + wall-clock code = time bomb; pin the clock.
- Agents cannot push code to main (pre-push main-push guard); even a one-line test fix goes through a PR.
- After `pan sync-main` moves an approved PR's head, the merge door refuses (`not approved at PR HEAD`) even though the merge-train board shows the car `ready`. Run `pan review request <id>` right after the sync, not after the checks finish.
- `pan sync-main` auto-commits a dirty tree first: the work agent's own uncommitted copy of the same test fix conflicted with main. Revert it in the workspace, then re-sync.

## 2026-12-10 — start gates for the wiki/viewer set (PAN-6387..6390, 6400, 6403)

Order lives in `.pan/drafts/pan-6387-6390-strategy.md`. Start each only after its prerequisites have MERGED: 6389 + 6390 first; 6387 after 6389; 6400 after 6390; 6388 after 6387 + 6390 + 6400; 6403 after 6388. PAN-6403 touches `.github/workflows/release.yml`: the agent isolates that commit; the Flywheel pushes it over SSH (gh OAuth lacks `workflow` scope). After it merges, the first `@overdeck/okf` npm publish needs the operator's one-time sign-in (docs/RELEASING.md).
- 2026-12-10 update: PAN-6405 (after 6388) and PAN-6404 (after 6387 + 6388 + 6405) joined the set; order book `2026-12-10-wiki-and-viewer-pan-6387-set` holds every prerequisite. 6403 and 6405 may run together (small WikiView.tsx conflict for the second to merge). Do not hold PAN-6404's merge for its live desktop check (AC-11). Operator authorised starting all of them without another go-ahead.
- 2026-12-10 release plan (operator-authorised via conv-20261210-b037; no further approval needed):
  - Release 1 = `pan release stable --version 0.95.0` once PAN-6403 is merged and main CI is green on that commit (PAN-6405 rides along if merged). Steps: `ls changelog.d`, `pan release check`, `pan release stable --version 0.95.0`, `git push origin main`, `git push origin v0.95.0`, watch release.yml, then the pan-release clean-install check for @overdeck/core@0.95.0.
  - Release 2 = the next stable once PAN-6404 and the rest of the set merge.
  - PAN-6403's release.yml commit must be on main before release 1. If it is refused for the `workflow` scope, push it over SSH.
  - Tell conv-20261210-b037 when: PAN-6403 merges; the v0.95.0 tag is pushed, with the release.yml result; any workflow-scope refusal happens. The @overdeck/okf first publish (placeholder + Trusted Publisher) is theirs.
  - Done = `npm view` shows 0.95.0 for @overdeck/core and @overdeck/okf.

## 2026-12-10 — releasing: deploy first, keep test output (v0.95.0)

- `pan` runs the deployed generation (`~/.overdeck/cli-bin/pan`), not the checkout. A PR that changes `src/cli/commands/release.ts` (PAN-6403 added packages/okf as a fourth manifest) has no effect on `pan release stable` until `pan reload` ships it. The first 0.95.0 cut left okf at 0.94.3; release.yml's tag guard would have failed. It was caught before the push. Run `pan reload` before cutting a release that includes release-path changes, and check every manifest version in the release commit.
- A new workspace package needs `bun install` in the primary checkout before `pan release check` builds it (`vite: not found`, exit 127).
- Local `npm test` inside the Flywheel conversation fails for environment reasons only: `OVERDECK_AGENT_ID`/`OVERDECK_CONVERSATION` leak into the guard and fixture tests; a machine-level DASHSCOPE base URL; the tsx worker module missing from the local bun store; ignored `sync-sources/hooks/*.map` files. Re-run the failures with `env -u OVERDECK_*` before deciding `--skip-tests` is honest. Never pipe the check through `| tail`; write it to a log.

## 2026-12-11 — PAN-6404 stalled after CodeRabbit fixes (#6422)

- The agent pushed its CodeRabbit fixes (50762d3ee, 01:55 UTC), but no `review.requested` followed the 01:42 verdict on the old head. The agent went idle (STUCK, last activity 02:07). Its tree held only server-written continue-file notes (`ci-monitor → FAILED — seq 2/3`, 01:56). Those are CI feedback for the earlier head.
- Hypothesis (unconfirmed, single instance): the agent read the stale CI-failed feedback as its open task, found CI green, and ended its turn without `pan review request`. Also, the server-written continue notes leave the tree dirty, and the agent's strict review door (`review-dirty-check.ts`, PAN-5925) refuses on dirt. So even a request by the agent would need a commit first.
- Action: committed the continue file, ran `pan review request PAN-6404` (verification already running). If a second issue stalls the same way, file the class: the server should not leave the agent's review door blocked by its own notes.
- 2026-12-11 02:50 UTC: v0.95.0 release.yml run 48692253723 failed at the npm job: `@overdeck/core@0.95.0` is staged on npm and needs maintainer approval (2FA). conv-20261210-b037 owns it from here: the operator's approval, re-running the failed npm job, and contracts/desktop/okf. The Flywheel must not re-run that job or re-tag 0.95.0. Release 2 (after PAN-6404) is held until that conversation confirms 0.95.0 is fully on npm.
- Correction (messages crossed): the final split is that the Flywheel polls `npm view @overdeck/core@0.95.0`, re-runs the failed npm job once it is visible, watches contracts/desktop for staging, and reports each result to conv-20261210-b037. That conversation handles the operator side, approvals and the hand publish of @overdeck/okf@0.95.0. Release 2 still waits until 0.95.0 is fully on npm.
- Final word from conv-20261210-b037 (supersedes the correction above): that conversation owns the v0.95.0 npm job re-run and everything after it. The Flywheel's re-run watcher is stopped. The Flywheel owns PAN-6404 and release 2, held until it confirms 0.95.0 is fully on npm.
- 2026-12-11 13:11 UTC: @overdeck/okf 0.96.0 is on npm (hand publish by conv-20261210-b037). HOLD every release tag until that conversation confirms the npm Trusted Publisher for @overdeck/okf (eltmon / overdeck / release.yml). The package now exists, so `--skip-unpublished` no longer skips it, and a tag cut before the Trusted Publisher is set fails at the okf publish step.
- Learned: the ~30-minute "staged" holds on core/desktop are npm's automated review (version status "Validating"), not a maintainer approval. The npm job's 20-minute visibility wait is too short for it; conv-20261210-b037 is filing that. Until it is fixed, expect the npm job to fail once per release, and re-run it with `gh run rerun <id> --failed` once `npm view` shows the version.
- 2026-12-11 13:40 UTC: release hold lifted; the @overdeck/okf Trusted Publisher must be validated by one CI publish before 2026-12-13 13:36 UTC. Plan: cut 0.96.1 after PAN-6425 (npm job wait vs npm's automated review) merges, and no later than 2026-12-12 17:00 UTC regardless. Overdeck schedule 14 (conv-flywheel, cron `0 17 12 12 *` UTC) fires that deadline; delete it after the tag is pushed. Expect the okf step to be held in npm review like core/desktop.
- Substrate: `pan conv schedule add self` failed inside the Flywheel because `getConversationByTmuxSession` strips `conv-` and the Flywheel's row is named `conv-flywheel` (PAN-6426, started). Workaround until it lands: pass the conversation number (4354).
- 2026-12-11 15:26 UTC: v0.96.1 tagged (1945d6d1759) with PAN-6425 and PAN-6426, after main CI passed on 59e6b20e6 and the reload went live on it. Release run 48813456758. Schedule 14 removed. Shepherd re-runs the npm job only after `npm view` shows the held version. conv-20261210-b037 verifies the okf OIDC publish and the Trusted Publisher turning Valid.
- 2026-12-11 17:35 UTC: v0.96.1 attempt 1 failed at desktop: npm's review held @overdeck/desktop@0.96.1 past PAN-6425's 45-minute wait (core held ~20 min, contracts ~5). So a longer wait reduces re-runs but does not remove them. conv-20261210-b037 owns the re-run (its watcher re-runs only when the latest attempt is completed/failure); the Flywheel's shepherd is stopped to avoid two owners. Shepherd fix: a run still in progress after its 120-minute wait used to read as "failed outside the npm job"; it now says so and stops.

## 2026-12-12: local lint takes 30-45 minutes per run (PAN-6447)
- Seen on PAN-6435: three `npm run lint` runs, one per item, each 30-45 min. PAN-6434 and PAN-6436 waited 10+ min per typecheck at the same time. Agents look idle ("low activity") while they wait. That's a slow gate, not a stall, so don't send recovery verbs. Check `pstree` on the agent's `npm run lint` first.
- Cause: `lint` chains `lint:effect-diagnostics` (a second full tsc chain) behind the 2-slot gate admission queue, and agents run it per item even though the verification gate runs it again. PAN-6447 adds a cheap per-item `lint:changed`.
- Also: the browser engine launch gate (CPU and memory headroom) was removed on the operator's call (PAN-6435). Busy-machine checks must never block an operator-opened browser.

## 2026-12-12: gate admission head blocks the queue (PAN-6448)
- PAN-6434's `vitest run <17 files>` was keyed `vitest:.:suite` (more than 10 filters means "suite", `FILES_SHAPE_MAX_FILTERS` in `tests/vitest-cpu-admission.ts`), so it was sized at 11.7 GB. With 14.7 GB free, it could pass neither the soft reserve nor the hard-reserve head-alone path. It held the queue head for 30 min, twice, and blocked PAN-6436's Vitest run and PAN-6447's typecheck.
- How to check: `~/.overdeck/verification-workers/admission/waiter-*.json` shows each waiter's `reason` (memory or queue) and `blocker`. Read that before calling an agent stuck.
- Told PAN-6434 to batch Vitest at 10 files or fewer until PAN-6448 lands.

## 2026-12-12: a planning agent died during a pan reload restart (PAN-6442, one instance)
- At 16:00:33 UTC, right when `pan restart approve` restarted the dashboard for a deploy, `planning-pan-6442`'s `pan plan finalize` exited 137 and its Herdr pane disappeared (`settleDeadAgentStates: absent from the herdr inventory`). The PAN-6445 work agent survived the same restart. Hypothesis: the reload kills processes tied to the replaced deployment generation (the reload log lists "stray processes" in `.pan-reload-generation-b`), and a long `pan plan finalize` run from an agent pane is one of them. If it happens again, file the class with the reload's kill list as evidence.
- Recovery: `pan start <id> --plan auto` again. The spec written in the workspace survives.

## 2026-12-12: unclean reboot, DF stream and resuming conversations
- A message to a stopped conversation resumes it. Resuming one DFAI conversation (20261207-9529, the stream coordinator) woke the Overseer through `pan tell`, and the pair restarted the whole DF stream stack. Before bulk-resuming conversations, leave out every conversation that coordinates others. The DF stream's off switches are `runs/live/df_off` and `runs/live/offair` in ~/Projects/dfai. Its 29 `dfai-*` user units are mostly not enabled at boot.
- A 15 GB-per-call ffmpeg loop in a video conversation caused the 14:01 UTC global OOM. Runaway processes are surfaced, not killed: `pan tell` the owner with the fix.

## 2026-12-14 — review request right after push answers "already passed" (PAN-6527)

- PAN-6512 / PR #6524: CodeRabbit feedback arrived after approval; the agent pushed fixes and ran `pan review request` in the same command; the guard answered "Review already passed" and nothing retried, so the issue stalled on a stale approval.
- Hypothesis: `readApprovalStandsAtHead` (merge-gate.ts:297) read GitHub's PR head before GitHub registered the push. Supported: the same request 11 minutes later dispatched verification normally.
- Recovery: one `pan review request PAN-6512` once GitHub showed the new head. Filed PAN-6527 (review routes, TENET-10: needs a supervised handoff).
- Watch for it: an issue whose journal shows `feedback.delivered` after `review.verdict APPROVED`, then no `verification.started` for the new head.

## 2026-12-14 — participant-roster e2e spec times out in test-shard 4 (PAN-6532)

- `tests/e2e/participant-roster.spec.ts` (from PAN-4971) starts a fresh Vite dev server per run; the first `page.goto` cold-compiles the harness. 215 s on its PR, then over the 300 s timeout on main 2f5e03feb and on PR #6533.
- Recurrence (main + a second PR) made it a class: filed PAN-6532 with evidence and launched it with `pan start`, although it is off-book, because it blocks book merges.
- Until it lands: when it is a shard's only failure, re-run the failed jobs (after the run completes) instead of sending the agent to "fix" a test it did not break.

## 2026-12-14 — gate admission starved by one outlier footprint (PAN-6541)

- Three book agents (PAN-6149, PAN-6516, PAN-6515) sat in the test admission queue for up to 29 min with the CPU idle. `~/.overdeck/verification-workers/admission/starvation.json` showed the head blocked on memory.
- Cause: the shared key `vitest:.:files` had a 5.4 GiB peak from an e2e harness run, and the estimate is the max of the last 5 peaks. With 12.3 GB available (109 live Codex app-servers held about 14 GB) no 5.8 GB waiter fit above the 8 GiB hard reserve.
- Recovery (once): backed up the footprint file to the scratchpad and removed the >3 GB peaks. The waiters re-estimated at 1.07 GiB and the head was admitted within a minute. Filed PAN-6541 and started it.
- Watch for: agents idle with "queued behind the shared test admission queue", CPU pressure low, `starvation.json` present. Read the footprint file for the waiter's key before anything else.

## 2026-12-14 — never pull --no-rebase onto main before pushing bookkeeping

A bookkeeping commit made while local main was behind, then `git pull --no-rebase`, created merge commit bab7f78 on main. That pushed the real merges off the first-parent chain, and close-out main-verify (rev-list --first-parent) then saw no green later run for PAN-6564/6521/6566. Fix filed as PAN-6591. Practice: `git pull --ff-only` BEFORE committing bookkeeping on main, so main stays linear.

## 2026-12-15 — launch-remote.test.ts first failure (watch for recurrence)

main cf87d7415 (run 49475565769, test-shard 4/4): `src/lib/lanes/__tests__/launch-remote.test.ts` "a local launch refuses with 500 when every name candidate is taken" failed, retry included. The throw came from the FIRST (remote, key r1) launchLane at line 290, not the expected second one. The test pins Math.random to 0.25, so a name already reserved by an earlier test or attempt makes the first launch fail too (and the retry cannot pass). It passes in isolation locally. If it recurs, file it: the test must reset the remote-lane reservation store between tests.

## 2026-12-15 — a red main makes agents patch the shared failing test in their own branches

main was red ~2 h (PAN-6600 divider spec, sub-pixel flake). PAN-6150, PAN-6507, PAN-6527 and PAN-6612 each edited tests/pan-6600-left-column-dividers.spec.ts on their branches to get their PR CI green, so all four conflicted with main once PAN-6621 fixed it there. Lessons: (1) a flaky new spec on main is P0, fix or exclude it within minutes, not hours; (2) the release flow needs main quiet: auto-merge merged #6609 mid-release and cancelled the CI run the tag waited on (cancel-loop workaround used); (3) when Claude hit its weekly limit, the openai preset moved planning to GPT and the GPT critic then refused same-family plans (CRITIC_LABELS) until Claude returned.

## 2026-12-16 — PAN-6640 (stale AskUserQuestion re-shown)

- **Substrate fix:** Claude Code writes `api-request-blob` transcript lines that copy past model requests and have no timestamp. `scanPendingInputs` (src/lib/agent-enrichment.ts) read `tool_use` from every record, so an answered AskUserQuestion copied into a blob came back as a new pending question with `askedAt=now`. It surfaced when a usage-limited conversation resumed. Fixed by reading `tool_use` only from `assistant` records and `tool_result` only from `user` records (merged 55bcc3403, deployed, closed).
- **Learning:** any transcript scanner that walks `message.content` must filter by record type. Blob lines carry old content without its answers.
- **Learning:** the PAN-6612 activity-panel spec asserted the name URL `/conv/<name>`, but PAN-6610 made `/conv/<numeric id>` canonical about 1 s after a pane opens. The spec passed on main only by winning that race and failed 2 of 2 times on the PAN-6640 branch. Before calling a deterministic branch failure a flake, check the design PRD of the feature the spec covers; here it showed the assertion itself was wrong.

## 2026-12-18 — planned issues sit when the work-agent count is in the warning band

- **What happened:** PAN-6079 finished planning at 14:52 UTC, but its work agent never started. The auto-spawn was refused ("Work agent count is at the configured ceiling (10/10)") and journaled as `handoff.deferred`. Deacon-lite's `retryDeferredHandoffs` (`src/lib/cloister/deferred-handoff.ts`) retries with no guardrail acknowledgement, so it is refused again while the count is in the warning band ("high (8/10)", `agentWarnCount` in `src/dashboard/server/routes/agents/shared.ts` around line 748).
- **Learning:** with many agents in flight, a planned issue waits until the count drops below the warning level, which can take hours. This is by design (a machine never waives a health warning). When the operator wants everything moving and memory pressure is low, the Flywheel runs `pan start <id>` itself, because the CLI start acknowledges the warning. Check `pan show <id> --health` for "planning-… was stopped" and the issue's `.overdeck/pipeline.jsonl` for `handoff.deferred`.
- **Operator direction (2026-12-18):** never leave work sitting. Queue books, start top backlog issues, route TENET-10 machinery through supervised `pan handoff`, drive stale PRs, and close merged issues.

## 2026-12-18 — handoff PR refused: adopted workspace behind the PR head

- **What happened:** PR #6683 (PAN-5819, a supervised handoff) was approved at 16ebb435c, but the merge door refused it: "the workspace HEAD 3cd7a3af0b2f is not the PR head". PR adoption had created `workspaces/feature-pan-5819` at the first commit; the handoff then pushed a second commit from its own worktree, so the adopted workspace stayed one commit behind.
- **Fix used:** the review approved the PR head, so `git -C workspaces/feature-pan-<n> merge --ff-only origin/feature/pan-<n>` and retry the merge.
- **Learning:** handoff PRs that push more commits after adoption leave the adopted workspace behind. Check `pan`'s refusal text before assuming a review problem. If it recurs on another handoff, file it as a substrate bug (adoption should follow the branch).

## 2026-12-18 — the Flywheel was the largest single GitHub poller

- **What happened:** GitHub's secondary limit on the Actions API stalled merges and deploys for about 20 minutes, and the REST quota ran out again soon after. The PAN-6698 PRD's measurement (local quota ledger, 19:00–21:18 UTC) ranked `conv-flywheel` as the top agent-shim user, with 353 `gh` processes, ahead of any work agent.
- **Cause:** the scratchpad merge and deploy watchers each poll `gh run list --workflow CI` (which also lists workflows) and `gh pr view/checks` every 60 s, and several ran at once.
- **Learning:** until PAN-6698's wait API ships, run at most one watcher per stage, poll no faster than every 3 minutes, use `gh run list --branch main -L 6 --json workflowName,…` and filter on `workflowName` instead of `--workflow CI`, and prefer checking state once per tick over background loops. Then switch the watchers to `pan pr wait` and `pan ci wait`.

## 2026-12-19 — CI queue: superseded main runs starve everything

- **What happened:** at 03:25 UTC seven `main` CI runs were queued and none running, behind ~10 PR runs. `ci.yml` gives every main push its own concurrency group and never cancels, so a merge burst queues a full 22-job, 113-runner-minute run per merge, and the free tier runs about one CI run at a time. Deploys waited over an hour.
- **What the Flywheel did:** cancelled the six older queued main runs (`gh run cancel <id>`), kept the newest, and deployed every pending merge from that one run with a single `deploy-close.sh <newest-sha> <all issues>`. Deploys only use the newest run, and close-out accepts green CI on a descendant commit (PAN-6591).
- **Until PAN-6765 lands:** after a merge burst, cancel queued main runs that a newer queued main run supersedes, and batch deploys onto the newest commit. Never cancel the newest main run or a running one.

## 2026-12-19 — release 0.97.0

- **Merge approved PRs independently.** One watcher that lists all open PRs every 30 s and merges each when approved and green replaced a one-at-a-time queue that polled every 2 to 3 minutes.
- **Prepare the release while the last `main` CI runs.** Commit and tag `release stable` in a clean clone, push only after CI passes on the same code. This saves the build time and gives time to proofread `changelog.mdx` before it is public.
- **Release from a clean clone, not the primary checkout.** `release stable` needs a clean tree, and other sessions leave edits in the primary checkout.
- **npm's automated review held `@overdeck/core` for 56 minutes** (54 to 56 minutes is normal, not a failure). GitHub runners are idle then, so next-release PRs can use them.
- **`pan tell` takes a conversation name (`conv-…`), not its number.** A bare number finds an issue agent first.
- **Never-cleaned handoff worktrees** were the cause of the full disk: the handoff brief counted as a file to keep (#6828), and `--fresh` handoffs had no parent link (#6840). Both are fixed.
- **An issue fixed in another issue's PR does not close through `pan close`** (canonical state `todo`). Close it with `gh issue close` and evidence.

## 2026-12-20 — release 0.98.0 and the evening after the reboot

- **Read a ticket to its end before recommending what it asks for.** The operator's GitHub App got `issues: read` on the Flywheel's advice, partly for #5263. The "Cost warning" further down in #5263 said that this makes membership ask about every open issue. GraphQL use doubled (1,783 to 3,713 of 5,000 an hour) until #6916.
- **The quota that matters is the dashboard's login.** `gh api rate_limit` in the Flywheel's shell can answer for a different login. Read the `quota-sampler` rows (`"kind":"sample"`, `pool: user`) in `~/.overdeck/github-quota/ledger-*.jsonl`. The per-caller points in `pan doctor github-quota` are estimates and run higher.
- **Measure a saving after the deploy before reporting it.** #6879 was reported as "about 20 GitLab requests a minute"; that was only the listings, and the real median was 52 (#6908).
- **Test a risky merge live before npm gets it.** The 0.98.0 script waited for a GO file. The live checks then found the raw OpenCode card (#6906) and cut-off piped output (#6907), neither caused by the release.
- **A new npm package needs the operator twice:** the first publish (one-time code) and its Trusted Publisher (security key, asked again on save). Set both up before the release day.
- **`main` lint can break from a docs commit.** A design mockup with the old product name failed `lint:overdeck-boundaries` for every PR, because CI tests each PR merged with `main`.
- **Point a deploy at the version CI already runs.** Moving it to a newer merge costs another full run. Check the merge order with `git merge-base --is-ancestor` after a fetch that worked.
- **`pan shutdown` stops idle conversations too.** Before #6897 the resume dialog did not say so. To resume without starting a turn, send `sendResumeContract: false` (the dialog's checkbox).

## 2026-12-20 — main red from tests, not code

- **Count-bounded waits on real I/O are a class.** Three tests failed main or PRs in one day because they spun a fixed number of event-loop turns or fake-clock steps while real file work ran: PAN-6934 (conversation-message-rewind-snapshot, twice), then the anywhere-integrations `until()` helper added by PAN-6924. Filed the class as PAN-6939 (fix the helper, audit similar loops, add a guard). When a red test shows "Test timed out" or "condition never held" in a file the PR does not touch, look for this pattern first.
- **"Worker exited unexpectedly" with every test green** came from `reload-health-timeout.integration.test.ts`: its mock left the real `restartDashboard` teardown in place, and the real port-owner probe SIGTERMed whatever process held a released port, sometimes another Vitest worker (PAN-6932). Find the crashed file by rebuilding the shard: Vitest orders files by sha1 of `/` + path and slices them; the one file missing from the finished list is the culprit.
- **My own watcher scripts collided.** Two copies of `main-ci-wait2.sh` sent the same `gh run list` within 30 s, the gh shim refused one each time, and stderr went to /dev/null, so a deploy waited 15 minutes for nothing. Run one waiter per sha, never two watchers for one issue, and do not hide gh errors.
- **mawk buffers its input in a pipe**, so `| awk '...'` in a Monitor stays silent. Use a bash `while read` loop for dedupe (`watch-events.sh`).
- `gh api .../logs` refuses output with terminal escapes unless `--allow-escape-sequences` is passed.
- A parent ticket whose children are all closed needs `--accept-review --accept-tests --accept-verification --accept-post-merge --accept-merged` to close; take the operator's OK first (PAN-6505).

## 2026-12-21 — PAN-6944 priority and an xBRIEF viewer hold

- **Operator direction (02:5x UTC):** PAN-6944 (issues that span registered projects) is the next priority in the December intake book (A161). Its planning (`pan plan PAN-6944 --auto --local`) runs in `workspaces/feature-pan-6944`; start work from that finalized xBRIEF without re-planning or repeating the PRD review. Its PRD touches merge-ops, the merge-set gate, auto-merge, deacon-lite and agent spawn, so it goes through a supervised `pan handoff` in that workspace (TENET-10). Report the actual start to `conv-20261221-5178` with `pan tell`.
- **Hold:** keep the upcoming standalone xBRIEF viewer request out of pickup until the operator gives design feedback.
- PAN-6943 merged as 3afe324 (PR #6946) but its issue stayed open; reconcile it through deploy and close-out, never by relaunching it.
- `pan reload` refuses to run from a non-primary checkout; run it with `cd /home/eltmon/Projects/overdeck`.
- **Miss (04:00 UTC):** PAN-6395 and PAN-6397 showed "Starts next" in the December intake book with closed prereqs, yet nothing started them. Book membership already stands in for `released` (`isAutoPickable`), and `auto_pickup_backlog` only covers the rest of the backlog. The server's `decideAutonomousWorkDispatch` only gates a post-planning auto-start; it never picks unplanned book items. Picking them is the Flywheel's Phase 2, which this run skipped while draining and the previous run skipped because it believed the book was nearly done. Every tick must walk the bound book's Lane A for items with terminal prereqs and no workspace, not only drain in-flight work.
- PAN-6395 touches the Flywheel skill and `autonomous-work-dispatch.ts` (TENET-10) and shares 8 files with PAN-6944, so it was planned (`pan plan PAN-6395 --auto`) and its implementation goes through a supervised handoff, sequenced after PAN-6944.
- **04:56 UTC, PAN-6397 idle after item 1 of 15.** Evidence: the transcript's last assistant turn (04:45Z) is a finished-item report ending "Fourteen items remain, done one at a time. The next is `list-model`", and lifecycle.log shows no crash or stop. Hypothesis: the work agent ended its turn on a progress summary instead of claiming the next item. Recovery: one `pan tell` to continue. If a second work agent stops this way, it is a class: look at what in the work-agent prompt invites a per-item report-and-stop.
- **`pan reload` builds `origin/main` HEAD, not the newest CI-green commit.** At 05:05Z it built 5770dfc (a merge whose CI was still running) though I meant to deploy 416e719. The restart then waits for approval, so the deploy rule is enforced at approval time: run `pan ci wait main --commit <built sha>` before `pan restart approve`. Merge after a reload starts, not before, when only the older commit has green CI.
- **Class filed: PAN-6963.** PAN-6397 and PAN-6957 both ended a turn after item 1 with items left. `checkStuckWorkAgents` (deacon-lite.ts:116) only nudges agents with unpushed commits, and the work protocol pushes every item, so between-item stops are never nudged. Supervised handoff conv 5383, worktree ~/Projects/hoff-pan-6963.
- **12:05 UTC, PR #6974 (PAN-6395) red on test-e2e:** `tests/pan-6528-integrations-panel.spec.ts:231` "every control works from the keyboard" timed out (60 s) waiting for `[data-component="anywhere-integrations-panel"]` on /settings, while the same spec's other cases passed in that run and the PR touches no integrations code. Treated as a flake and re-ran the failed jobs once. If it fails again on this or another PR, file it as a flaky e2e test (settings page slow to render the panel under CI load).
- **14:05 UTC, PAN-6979 (one ticket across many repos):** operator's go. Planning with `pan plan --auto` (not `pan start`), because it extends PR adoption and the merge-set gate (TENET-10). When planning finalizes, launch a supervised handoff in workspaces/feature-pan-6979 like PAN-6944/PAN-6395, merging main first. It follows PAN-6944 (shipped behind OVERDECK_REGISTERED_MEMBERS=1).
- **14:31 UTC, PAN-6980:** planning finalized, then the post-planning handoff was deferred with `stack-unhealthy` ("Workspace docker stack for PAN-6980 is not healthy"). Started it with `pan start PAN-6980 --host --yes`. Same class as the 2026-11-17 PAN-5484 entry (PAN-5498); if a third issue stalls on stack-unhealthy after planning, read why the stack is unhealthy and file it.
- **14:51 UTC, release 0.98.0 (operator asked):** the Dec 20 local 0.98.0 commit/tag in ~/Projects/release-overdeck was never pushed; deleted it, reset that clone to origin/main 8fdfe7f, cut 0.98.0 fresh with `OVERDECK_OPERATOR_COMMIT=1 pan release stable --version 0.98.0 --skip-tests` (CI was green on 9fa0713, only bookkeeping after), pushed main f6b6cf6 and tag v0.98.0. Release run 50826772304. @overdeck/timelapse may fail to publish if its Trusted Publisher is still unsaved; the publish step is retry-safe (rerun the failed job after the operator saves it).
- **16:10 UTC, release 0.98.0 npm job:** core, contracts, desktop and okf published with provenance (core then sat in npm's automated review). `@overdeck/timelapse` failed `ENEEDAUTH` because its Trusted Publisher was never saved (operator's security-key step), so the wait step and the GitHub Release job were skipped. Recovery: after the operator saves timelapse's Trusted Publisher, `gh run rerun 50826772304 --failed` (the publish script skips versions already on npm). Lesson: a package whose Trusted Publisher isn't saved breaks the whole release job; it should be skipped with a warning like an unbootstrapped package, not fail the release. File that if it recurs.
- **17:5x UTC, two misses found together:** (1) PAN-6979's plan finalized at 14:22Z and I never launched its supervised handoff for 3.5 h; the Deacon's startable check did not flag it because the mockup conversation linked to that issue counts as an agent. Launched it (conv 5408). (2) That mockup conversation (conv-20261221-3004, started by `start_conversation`) never ran: its 21-line first message sat pasted but unsubmitted in the composer (`❯ [Pasted text #1 +21 lines]`). One `herdr pane send-keys <pane> Enter` started it. Filed PAN-7006 (supervised handoff conv 5409). Until it lands: after every `start_conversation` or `pan handoff`, read the pane 30 s later and confirm the turn started (ctx/out tokens rising, no `[Pasted text` in the composer).
- **20:12 UTC, my own acceptance criterion starved the host.** PAN-7000's acceptance (written by me) said "run the spec 20 times locally under CPU load". The agent did it twice: 33 `sh -c 'while :; do :; done'` burners plus Playwright `--workers=8 --repeat-each=20`, ~50 min per run. Load average hit ~100 on 24 cores, CPU PSI stayed ~65 for over an hour, the gate queue dropped to one slot (CPU-pressure rule), and post-planning auto-starts were deferred on the CPU guardrail (PAN-6984, PAN-6985 needed manual `pan start`). Lesson: never ask an agent to generate synthetic CPU load on the shared host; ask for `--repeat-each` with normal workers, or a CI-run loop, instead.

## 2026-12-21 — Opus 5.6 support + npm release (operator: "ASAP")
- PAN-7017 adds `claude-opus-5-6` AND `claude-sonnet-5-6` (operator added Sonnet 5.6 the same evening) to catalog/pickers/cost/routing (same prices as the 5.5s; no default change). Started with `pan start --plan auto`; the planner was told of the Sonnet scope change mid-planning.
- When PAN-7017 merges and main CI is green on its merge commit: deploy (`pan reload`), then cut the next stable release from `~/Projects/release-overdeck` (0.98.0 is the latest; next is 0.98.1 unless a minor bump is warranted by changelog.d), push main + tag, clean-install check with `npx --cache <tmp> @overdeck/core@X --version`. The operator asked for this directly, so no extra approval is needed.
- 2026-12-22: timelapse Trusted Publisher saved (GitHub Actions, eltmon/overdeck, release.yml, Allow npm publish ticked so releases publish directly instead of staging). Re-ran run 50826772304 --failed: @overdeck/timelapse@0.98.0 published (validates the publisher) and GitHub Release v0.98.0 cut (11 assets). Release 0.98.0 is complete.
- Security book `2026-12-22-security-fixes-second-pass` (operator chose it 2026-12-22): pan start for 6255/6257/6258/6282/6283/6287/6288; supervised pan handoff (TENET-10) for 6256 (acp host), 6284 (terminal launch), 6285 (webhook/PR handling), 6286 (agent message delivery), one at a time.
- 2026-12-22 PAN-7018 (substrate): plan critic Codex worker for PAN-6255 round 2 failed to start twice: a false "exited before readiness" ~12 s after launch (runtime-command.ts:449 pane probe), then a retried `-worker-2` host stuck in `starting` with no kickoff for 10 min; the gate's re-run would wait on the same stuck session. Recovery: `pan kill agent-pan-6255-worker-2` + told the planner to re-run finalize. PAN-7018 touches the agents runtime (TENET-10): route via supervised handoff.

## 2026-12-22 ~01:50 UTC — relaunch on Opus 5.6 (operator request)
- PAN-7017 (Opus 5.6 + Sonnet 5.6) merged 6bbe114, CI green, deployed (buildCommit 6bbe114). `roles.flywheel.model` in ~/.overdeck/config.yaml set to `claude-opus-5-6`. This loop (conv-flywheel on Opus 5.5) relaunches itself fresh on Opus 5.6.
- Release 0.99.0 cut from ~/Projects/release-overdeck (commit 439ffff, tag v0.99.0 pushed); release.yml run 50948393853. SUCCESSOR TODO: when the run finishes, confirm npm lists 0.99.0 for @overdeck/core (and contracts, desktop, okf, timelapse), the GitHub Release v0.99.0 exists, and a clean-install check prints 0.99.0 (`T=$(mktemp -d); cd "$T"; npm_config_prefix="$T/prefix" npx --yes --cache "$T/cache" @overdeck/core@0.99.0 --version`). npm review can hold a version 30-55 min; if `npm` job fails with "not visible on npm", wait and `gh run rerun 50948393853 --failed`.
- In flight at handoff: PAN-7016 (e2e flake class, work), PAN-7020 (waiting-on-background-tasks strip, planning), PAN-6979 (workspaces UI w3-w5, handoff conv 20261221-5fed), security book `2026-12-22-security-fixes-second-pass` items PAN-6255/6257/6283 (work). Remaining security items: pan start 6258/6282/6287/6288; supervised handoff for 6256/6284/6285/6286 and PAN-7018 (plan critic start failure), one at a time.
- December book `2026-12-19-december-intake-dec-17-19` is nearly done; when it has no startable items, move pickup to the security book (operator chose it 2026-12-22).
- 2026-12-22 02:05 UTC (Opus 5.6 loop, tick 1): December book has no startable items, so pickup moved to the security book. Its `laneAConcurrency: 1` is the unset default, not an operator limit. Started PAN-6258 and PAN-6282 (planning). Launched PAN-7018 as a supervised handoff (conv 5420, ~/Projects/hoff-pan-7018) ahead of PAN-6256/6284/6285/6286, because every new plan runs the plan critic it repairs. Held PAN-6287 and PAN-6288 until host load drops (load ~96, CPU PSI ~65).
- PAN-6979 asks (od-7dad6305) which three repos or ticket its live merge check may use. Only the operator can name PRs to merge. The earlier placement question (od-5a20ec54) was built with the recommended option.
- `pan start` on a loaded host takes over 110 s; run it in the background, never under a short timeout.
- 2026-12-22 02:16 UTC: PAN-6282 needed no work. #6289 fixed it on Dec 7 with "Addresses #6282" (no closing keyword), so the issue stayed open; the operator approved closing it. Before starting a security-pass item, search merged PRs for its number (`gh pr list --state merged --search "<n> in:title,body"`). Checked 6256/6258/6284-6288: no earlier fix found. Leftover sandbox gaps filed as PAN-7023.
- Gates queue when less than 10 GB is free. `pan resources release-finished` (preview, then `--yes`) frees shipped handoff sessions and keeps their transcripts; run it before holding launches for memory.
- 2026-12-22 02:48 UTC, class (PAN-7000, PAN-7016): local Playwright runs skip the shared gate queue and use half the cores, so the queue's CPU rule holds everyone else's gates (PAN-6255 waited 20 min for one test file). Filed with file:line evidence; told PAN-7016 to use `--workers=4`. Until it lands, any brief that asks for repeat runs must say `--workers=4`.
- `pan reload` refuses to run from this ops worktree; run it as `(cd /home/eltmon/Projects/overdeck && pan reload)`. It builds origin/main in the deployment checkout, not the primary's HEAD.
- 2026-12-22 02:58 UTC, ROOT CAUSE (PAN-7008): the Deacon's `reapOrphanedDashboardServers` (every 10 min) kills every host `dist/dashboard/server.js` older than 120 s that does not own the live port, including Playwright's isolated test servers. Reaped counts equal failed tests in four PAN-7016 runs (20, 12, 12, 3). Earlier "connection refused under CPU load" diagnoses were wrong. Fix: supervised handoff from ~/Projects/hoff-pan-7008. Until it ships, keep local Playwright batches under 2 minutes. When a local e2e run fails, check `~/.overdeck/logs/deacon.log` for `orphan-server-reaper` first.
- Handoff briefs must say: push, `git switch --detach`, THEN open the PR. PAN-7018's brief detached after the PR opened, so pipeline adoption failed (checked-out-elsewhere) until the retry.
- 2026-12-22 03:22 UTC: release 0.99.0 is complete (run 50948393853 green, all five npm packages at 0.99.0, GitHub Release v0.99.0 with 11 assets, clean install of @overdeck/core prints 0.99.0). For about 2-8 minutes after publish, npm listed core 0.99.0 as `latest` while its tarball returned 404; it clears by itself, and the release job waits for it.
- 2026-12-22 04:15 UTC, security book: PAN-6255, 6257, 6283, 7018 and 7008 merged (7008 is the orphan reaper fix, 8a25cae). PAN-6256 is in PR #7032. PAN-6285 launched before PAN-6284 because anyone on GitHub can trigger it. Still to launch, one at a time: PAN-6284 (terminal launch), PAN-6286 (message delivery), then PAN-7028 (OpenCode 2.x cannot start; same launch code as PAN-6256, so after it lands).
- Security-pass PRs all edit the finding table in docs/SECURITY-AUDIT-2026-12-06.md and conflict there. Tell the agent to merge main and keep both rows.
- Each merge to main cancels the running main CI, so back-to-back merges delay the deploy. Wait on the newest merge commit and deploy once.
- 2026-12-22 04:33 UTC, correction to the 04:15 note on main CI: a run in progress on main is never cancelled (PAN-6630); only a queued run is replaced. The real blocker is that `pan reload` builds only the tip of origin/main, so the tip itself must be green. Filed with file:line evidence. Until it lands, deploy once in a gap after a group of merges.
- 2026-12-22 05:10 UTC: held PAN-6287's auto-merge (`pan merge cancel PAN-6287`, PR #7037 approved and green at 78e70913) so main's tip 5271fbc1 stays put until its CI passes and nine merged fixes can deploy. TODO for whoever runs the loop: right after that deploy, run `pan merge PAN-6287`. Hold PAN-6285 the same way if it is approved first.
- 2026-12-22 05:35 UTC: main CI red at 5271fbc1 from one e2e test (pan-6899-home-message-box:158, 35 px shift). No Home file changed since the last green commit, so it was treated as a flake: details on PAN-7031, failed job re-run once. If the re-run fails the same way, it is a real regression: diagnose before any merge. PAN-6287 stays held and nothing merges while main is red.
- 2026-12-22 05:52 UTC: deployed 0e87b717 (code 5271fbc1): PAN-7018, 6255, 6283, 7008, 6258, 6256, 6288, 7016, 7020. The e2e failure on main passed on its one re-run, so it was a flake (PAN-7031). PAN-6287 (82622eb) and PAN-6285 (9b05243) merged right after the build was pinned, so they go out next.
- Useful order while `pan reload` can only build main's tip (PAN-7036): hold auto-merges with `pan merge cancel`, start the reload once the tip is green, merge the held PRs as soon as `~/.overdeck/restart.lock` shows `targetSha`, then approve the restart after those merges finish.
- After deploying PAN-6255 the per-install CLIProxy key did not exist until `pan restart --cliproxy` ran. Done here; key 0600, unauthenticated requests get 401.
- 2026-12-22 06:26 UTC: deployed f9b437f1 (code 9b05243b): PAN-6285 and PAN-6287. PAN-6284 (e498817) merged after the build was pinned, so it goes out next. When PAN-6286 deploys, test message delivery at once: `pan tell` from this loop to a work agent and to a conversation.
- 2026-12-22 07:15 UTC, ROOT CAUSE (PAN-7044): `database is locked` 500s come from transactions that begin deferred, read, then write. In WAL mode a commit from another process in between makes SQLite refuse at once (errcode 517), and busy_timeout does not apply. Seen as a main CI failure at cc4ffaa2 (pan-6365-bot-tasks); reproduced with two connections. New `db.transaction` code that reads before it writes must pass 'immediate'. The failed CI job was re-run once.
- Merged and not yet deployed: PAN-6284, 7024, 6286, 7036, 7028 (tip 96775d27). After the deploy test `pan tell` (PAN-6286), and from then on deploy with the green-target option PAN-7036 added (see its docs in docs/MERGE-WORKFLOW.md).
- 2026-12-22: never `gh run rerun` an older main commit's CI while a newer commit's run is queued: they share one concurrency group, so the re-run cancels the queued newer run. Re-run only the tip.
- 2026-12-22 07:36 UTC: deployed fccb49a5 (code 96775d27): PAN-6284, 7024, 6286, 7036, 7028. `pan tell` from this loop to a work agent (turn confirmed) and to a conversation works after PAN-6286. The security book `2026-12-22-security-fixes-second-pass` is fully merged and deployed.
- From now on deploy with `(cd /home/eltmon/Projects/overdeck && pan reload --green)`: it builds the newest commit whose CI passed, so auto-merges no longer need holding. With nothing newer it does nothing and exits.
- 2026-12-22 07:41 UTC: both books are drained apart from PAN-6979 (operator), PAN-6698 (epic) and PAN-6396 (needs design). Prepared a DRAFT book `2026-12-22-faster-ci-tests-and-dashboard` (PAN-6112, 6111, 6115, 6116, 6114, 6128, 4544, 5972) for the operator to start or change. It is a draft: do not start its items until the operator does.
- 2026-12-22 08:55 UTC: deployed bddf2d27 with `pan reload --green` (first real use, worked): PAN-7023 and PAN-7044. All 12 security book issues are closed. `transaction()` now takes the write lock first by default; if the dashboard starts to stall on writes, look there.
- 2026-12-23 02:20 UTC (operator asked): added the 31 recent open issues (opened Dec 21-22) to the active December book, with PAN-7058 (opening an .xbrief.json file must use the xBRIEF viewer). Left out: PAN-6976 (epic), PAN-6953 (needs design), PAN-6698 (epic). Order: PAN-6949+7058 (handoff in workspaces/feature-pan-6949) and PAN-7052+7053+7054 (handoff ~/Projects/hoff-pan-7052) first, then PAN-7048, 7056, 6948 with `pan start`. Supervised handoffs still to launch, one at a time: PAN-7055 (deacon memory shedding), 7057 (late tool call), 7003 (review pipeline), 6965 (flywheel book release).
- Mistake to avoid: PAN-6949 was reported as "not started" although `feature/pan-6949` held a finished, unmerged implementation from Dec 20. "No agent running" in the status only says there is no agent. Check the workspace and branch (`git log origin/main..`) before saying an issue is unstarted.
- Claude weekly usage was 81% at 02:15 UTC, reset 2026-12-24 19:00 UTC. The previous night used about 13%. Launch in order of value.

## 2026-12-23 05:00 UTC

- PAN-7059 filed: a work agent start is refused right after its own stack rebuild, because the health re-check reads the shared cached container list. Three issues planned at the same moment hit it together; the retry two minutes later worked.
- `pan merge cancel <id>` blocks automatic merging for the whole issue on every later head (`auto-merge-rearm.ts`). Release it with `pan merge <id>`. GitHub keeps showing APPROVED after a push, so compare the `review.verdict` headSha with the PR head first. Holding PR #7062 this way let a second review catch a test that started real dashboard units on the host.
- An order book prerequisite counts as done only when its issue is closed, not merged. Close-out runs 60 minutes after the deploy, so a dependent issue waits about that long.
- Read the output of a background `pan start`: exit code 0 also covers "cannot start because prerequisite ...". I reported PAN-6952 as started when it was not.
- `/api/restart-gate` lists waiting restarts; there is no `pan restart status`.

## 2026-12-23 10:05 UTC

- A release needs the operator's "go" each time. Every past release had one; there is no standing approval. Prepare it, then ask.
- Automatic merging does not look at `main`. With a real failure on `main`, hold the merges by hand (`pan merge cancel <id>`). Noted on PAN-3554.
- `/api/plan-usage` and `gh run list` each returned one stale answer tonight (67% used; commits from the day before). Read again before acting on a surprising value.
- `pan ci wait --commit` needs the commit to exist in this checkout: run `git fetch` first. A dashboard restart ends the wait with exit 3.
- WebKit had disappeared from the Playwright cache. `npx playwright install webkit`, then copy the libraries from `~/.local/webkit-libs`, brings it back; it found a real 360 px overflow in PAN-6977.

## 2026-12-23 14:20 UTC — release 0.100.0 and the connect deploy

- Operator said "go release" at about 13:40 UTC. Cut from ~/Projects/release-overdeck: commit b6baf9b8bcc, tag v0.100.0, release.yml run 51346883981. TODO when it ends: all six packages at 0.100.0, GitHub Release v0.100.0, clean-install check.
- The operator published @overdeck/xbrief@0.100.0 by hand (first publish). Its Trusted Publisher is NOT set: npm wants one publish through a new one within 48 hours. Just before the next release tag, the operator runs `npm login`, then `npx --yes npm@latest trust github @overdeck/xbrief --file release.yml --repo eltmon/overdeck --allow-publish`. Without it that package is skipped with a warning; the release still goes ahead.
- The operator approved deploying PAN-6972 only. connect.overdeck.ai runs Worker c57b04a6 from f24dc4cf276 (worktree ~/Projects/ops-connect-6972), which leaves PAN-6978 out. PAN-6978 waits for its own yes; it must be deployed before Jira sign-in is unpaused.

## 2026-12-23 14:35 UTC

- connect.overdeck.ai now runs Worker fc04aa05 from v0.100.0: PAN-6972 and PAN-6978 are both live there. Jira sign-in stays paused; sharing still waits on a privacy policy page (overdeck-landing#18).
- Operator (2026-12-23): don't ration Claude usage; they will use a usage reset at 100%. The 93% limit is gone.
- Operator approved PAN-6979's live check with three private throwaway repos (overdeck-ticket-check-a, -b, -c). Do not delete them; list them for the operator.
- Operator idea, undecided: "Workstreams", a group above ticket workspaces for several tickets or work without a ticket. I proposed a thin layer after PAN-6979 ships, and asked how often they need it.
- PAN-6953 design pass started on request (conv 5508); PAN-7107 opens successors by default.

## 2026-12-23 15:40 UTC

- Release 0.100.0 is complete: run 51346883981 green, all six packages at 0.100.0 (xbrief first published by hand), GitHub Release v0.100.0, and a clean install of @overdeck/core prints 0.100.0. The full test step took longer than for 0.99.0; about 110 minutes from tag to npm.
- PAN-6953: the operator chose tree design B ("Thread") with the archive icon on archived children; the build is PAN-7110. Theme and unread mark: undecided. PAN-7109: I recommend the epic page (A) over a named group; undecided.
- PAN-7108 (let the tracker own a ticket's status) matters for the operator's work machine; start it when a slot frees.

## 2026-12-23 18:20 UTC

- Deployed here: main ff1822961 (PAN-7107, 7074, 7076, 7099). Merged since, not deployed: PAN-7061, PAN-7088 (text only). Deploy them together with PAN-7110.
- PAN-6979 live check: search, adopt, member merges and one merge.completed all worked; the GitHub ticket did not close. Causes and design are in PAN-7123: hand it to conv-20261221-5fed after PR #7125 merges. Keep the three overdeck-ticket-check-* test projects and OTC-1 until PAN-7123 is live-tested; then tell the operator the repo names, never delete them.
- PAN-7108 overlaps PAN-6979 in close-out and status-write code: after PR #7125 merges, tell PAN-7108 to merge main and keep one owner rule.
- PAN-7088 corrected the text instead of deleting sooner, so it needs no account-service deploy. PAN-7122 (abandoned sign-ins stay in relay memory) starts when a slot frees; its relay deploy needs the operator's yes.
- PR #7113 (PAN-6953 mockups) is approved and held open on purpose until the operator decides on the theme and the unread mark.
- Learning: with about 10 GB free, the 10 GB gate reserve makes tests run one at a time after a 5 minute wait. Agents should collect browser specs into one run and go on with other items meanwhile. Reading what a PR changes before calling it "the fix" would have avoided a wrong promise on PAN-7088.
- Next release (0.101.0): ask the operator once PAN-7110, PAN-6979 and PAN-7108 are merged. The @overdeck/xbrief trusted publisher must be set just before the tag.

## 2026-12-23 20:35 UTC, operator decisions

- PAN-7109: A, the epic page. Attachments stay on one machine at first. "Waits for" never blocks a merge. conv-20261223-0b66 records this, files three issues (Read, Store, Show), opens a docs PR and reports the numbers; put them in the order book in that order.
- PAN-6953: build both extras. The theme gets its own name because it is a third Overdeck theme: PAN-7134 "Blueprint" (my name, the operator may change it). The unread mark is PAN-7135. Both wait for PAN-7110. PR #7113 with the mockups is merged.
- From the work laptop: PAN-7119 (npx replaced a running dashboard's files) and PAN-7121 (handoff needs an author model after 0.100.0) are started and belong in 0.101.0. PAN-7128 (close items without a push) is next when a slot frees.
- PAN-7123: a gathered ticket whose home repository provably has no CI skips "verified on main" (Flywheel decision; the operator was told).
- The weekly limit stopped every agent at once and none came back by itself after the reset; each needed a pan tell.

## 2026-12-23 22:40 UTC

- PAN-7144 is urgent: PAN-6979's Workspaces section took 40 % of the left column and listed every ordinary issue. The operator: a workspace in that list is something made on purpose, for work that spans repositories. Rule: only spanning or gathered tickets and the operator's own workspaces; conversations are the largest block; every line can be dragged. No release before it is in. PAN-7130 keeps the server side (finished tickets that read as "working").
- PAN-7123 passed its live test: OTC-1 closed once. The three overdeck-ticket-check-* GitHub repositories are the operator's to delete; the operator has the links.
- The epic page is PAN-7137, 7138, 7139 (in the order book, after PAN-7130). A pull request found by key counts only after a confirm.
- PAN-7146: with free memory just under the soft reserve, every gate waited its own 5 minutes with nothing running. This cost most of the afternoon. Check verification-workers/admission for an empty owner slot before blaming memory.
- Three red verification rounds pause a work agent ("verification stuck after 3/3"). It looks idle, not paused, in the pipeline view: read lifecycle.log, then pan unpause.
- PAN-7122 needs no deploy: mcp.overdeck.ai is not switched on. The runbook reserves the relay deploy for the operator.

## 2026-12-24 00:47 UTC (19:47 local)

- The operator had to reboot at 19:37: the machine was unusable. Causes found: up to ten agents and their tests all day; the dashboard re-reading a 1.24 GB transcript 23 times in ten minutes (PAN-7155: a viewer reconnects every 10 to 50 s, the result is over the cache cap, and the subagent list reads the whole file on the main thread); and, in the last three minutes, a full build plus a 1.24 GB benchmark by the conversation I had just started. A backup, a film encode, a game and a stream ran too. sar has no sample after 19:30, so the last minutes are not measured.
- Free memory (17 GB) hid it. Look at CPU queue, disk pressure and swap, not only MemAvailable.
- PAN-7156: agent work needs its own systemd slice with low CPU and I/O weight and a memory ceiling. Until it lands: at most 3 working agents on this machine, no builds or benchmarks outside the gate queue, CI proves tests, and check /proc/pressure before every start.
- Paused by me until the machine is calm: PAN-7128, PAN-7130, PAN-7135. Resume them one at a time.

## 2026-12-24 02:50 UTC — UI lock-out, freezes, performance sweep

- **Lock-out (PAN-7164).** Node 22.22.0 can lose a gzip response body when an abort fires within about 1 ms of its end: `res.json()` never settles. One shared in-flight GitLab read had no time limit, so every later request for that project waited forever. At `http://localhost:3011` a browser has six connections for all tabs, so the hung polls also blocked every message and upload. A dashboard restart clears it. PR #7170 is merged; "sending goes first" follows as PR 2.
- **Freezes (PAN-7159).** Finding the turn of an edit sorted all messages for every edit. GET changes on a 1.2 GB conversation: 19.7 s before, 0.017 s after.
- **Deploy trap (PAN-7173).** `pan reload --green` gives up after one unanswered version check and tells nobody. If a deploy script waits without processor use, read the reload output.
- **`/proc/pressure/io` is false on this machine:** about 40 % while `total` stays at 24. Use cpu and memory.
- **Unstable test on main (PAN-7174):** `pan-7110-conversation-thread.spec.ts:91`, a race between hover and row movement. Rerun the failed job when it is the only failure.
- **Performance sweep (operator, 2026-12-23):** PAN-5972 with PAN-6176 (started programs), PAN-7176 (server processor, reads, database), PAN-7177 (browser tab), PAN-7178 (lint guards, hooks, temporary folders). One owner for each area.

## 2026-12-24 03:45 UTC — deadline: agents' scratch folders

- **Before 19:45 local time on 2026-12-24 (2026-12-25 00:45 UTC)** PR #7196 must be merged AND live. Until then the 14-day sweep (`src/lib/cloister/agent-tmp-sweep.ts`) does not recognize live agents under `~/.overdeck/tmp/claude-<uid>/s/` and would delete their folders (PAN-7190). Fallback: pause the Deacon; the sweep does not run while it is paused.
- Two answers are open with the operator: delete about 43 GB of old release-check folders (first table in the PAN-7178 comment 8019315464), and the size rule for scratch folders (proposed: over 500 MB after 3 idle days, the rest after 14). Delete nothing before the answer.
- PR #7180 (PAN-7164, sending goes first) is a draft on purpose until its author's 300-run experiment shows whether `pan-7160-attachment-upload.spec.ts:221` hangs because of the test or the read gate.

## 2026-12-24 05:00 UTC — night of the performance sweep

- **Queue for local tests (PAN-7218, P0).** Every waiting gate polled once a second and walked `/proc` and all tickets: 27 waiters used 7.3 cores. High load then stops admissions, so the queue grows. Until the fix is live, few agents help more than more slots. Paused for that: PAN-7134, 7200, 7208, 6087 (resume with `pan unpause` and `pan resume`). `maxAgents` 16, `quality_gate_slots` 4 (config backup `config.yaml.bak-20261223-limits`).
- **Pull requests of handoff agents.** The branch must be exactly `feature/pan-<open issue>`; anything else is never reviewed and nobody is told (PAN-7222). The worktree must be detached (`git switch --detach`, no untracked files in the way of the check) BEFORE `pan review request`. Otherwise Overdeck reviews in that worktree, and `pan merge` refuses at the end ("built outside pan start"): then merge on GitHub with `gh pr merge --squash --match-head-commit`, only when approved on that head, green and CLEAN (PAN-7097). Done so for #7196; #7224 (PAN-7201) needs it too.
- **Unstable browser tests.** `pan-7160-attachment-upload.spec.ts:221` and `pan-7144-conversation-room.spec.ts:153`; the repair is #7220 (PAN-7210). The banner "Live updates are delayed" moves the page by 35 px (PAN-7212).
- **CI.** #7202 cut a run from 28-30 to 15 minutes; the second round is moving from #7209 to `feature/pan-7199`. GitHub's runners are the bottleneck: combine changes, one push per round.
- **After the deploy of #7224:** ask the operator one real question with `pan ask` and check that the answer arrives. **After #7219:** `curl -I` with `Accept-Encoding: gzip` on one `/assets` script. **After #7180:** two tabs at http://localhost:3011, send a message.
- **Release 0.101.0** waits for the performance fixes to be live and quiet; ask the operator for the go.

## 2026-12-24 06:55 UTC — what is live, what to check next

- Live since 01:48 local: d9dce5478 (Backlog page, unread mark, cheap test queue, fewer reads). Next deploy after 02:14 local, because PAN-7176 takes a 60 s profile at 02:08.
- **After the next deploy (504796ac4 or newer, with #7219):** `node /home/eltmon/.overdeck/tmp/claude-1000/s/340488328306/scratchpad/m.cjs idle /conv/<id> 90` (2.5 min, one headless page, reads only). Before: 235 requests a minute visible, 63 hidden, 12.7 MB a minute; expected 80-100 and under 10. Also: `GET /api/needs-you/feeds` about once a minute and none of the nine old routes; `Content-Encoding: gzip` and `Cache-Control: immutable` on an `/assets` script.
- **PAN-6396 bug:** the Backlog page says "0 in progress" with live data; fix comes on `feature/pan-6396`.
- **Order of merges** because of `docs/TELEMETRY.md` and the viewer files: #7224 (PAN-7201), #7241 (PAN-7204), #7240 (PAN-7200, after #7235), #7242 (PAN-7208), #7233 (PAN-7164; clashes with #7242 in `ws-rpc.ts`), #7245 (PAN-5972). #7224 must be merged on GitHub itself (built in a handoff worktree).
- **PAN-7210 is no freeze:** 22 recorded hangs, the page kept working; only the old test was stuck in its cleanup.
- Merge queue: a pull request that waits for CI blocks ready ones, and after a restart the queue stands still until the next `pan merge` (PAN-7238).

## 2026-12-24, 02:42 local (night shift, continued)
- **Crash at 01:59:18 (35 s down):** PAN-7249, fixed by #7252. Until the fix is live: **no test browser against port 3011**. Details follow after the release.
- The review of #7252 found that its safety net could loop on a broken output pipe and write 1 GB of log a minute. Learned: a net for unknown errors must never log through the thing that may be broken.
- After a restart `resource-allocated` answers an empty list for minutes (PAN-7251). Pages showed "nothing is running". #7250 repairs the Backlog page only.
- Measured at 20 minutes of uptime: idle main thread 21 % of a core (was 49 %), longest stall 0.43 s (was 2.3 to 3.2 s), 60 % of the stall time is starting programs. PAN-7253 measures why a start is expensive before anything is built.
- I wrote an assumption (fork copies page tables) and a division of two measurements (47 ms) into PAN-7253 as facts, and corrected both. Learned: mark derived numbers as derived in the issue itself.
- Live since 02:29: build 504796ac4 (#7219, #7230, #7235, #7236). Merged and waiting for the next deploy: #7233, #7240, #7250, #7245.
- 03:16: #7257 (PAN-7212, quieter restart notices) merged although I had promised the operator to wait for a yes. Overdeck's auto-merge scheduler merges every approved, green pull request by itself. Learned: a pull request that waits for the operator must be a **draft** from the start; not running `pan merge` is no hold.
- 02:52: the automatic close-out closed PAN-7176 after a "Part of" pull request and archived its working conversation (PAN-7259). Learned: when a conversation is missing from the pane list, look at once; reopen, unarchive, resume.
- 03:14: build 74dc8bcca is live (#7233, #7240, #7250, #7245, #7239, #7242).

## 2026-12-24, 05:07 local (night shift, continued)
- Live: 04:19 build 10c8b2d4c (#7252 crash fix, #7241 bars, #7256, #7257 + #7264 notices, #7258); 04:52 build ddb98135f (#7224 clickable questions). Lined up: abb5dfdd6 (#7246 Blueprint, #7267 epic page 1, #7269 helper process).
- **Two green pull requests were red together** (#7257 and #7242, top bar at 1280 px); main was red from 03:16 to 03:50. Learned: read the failed test on main before blaming the pull request; the forward fix was quicker than a revert, because a revert that removes tests needs the operator's waiver. PAN-7272: while main is red, only its repair merges, and the merges since the last green are named.
- **Do not cancel CI runs without telling the owner**: one agent asked the operator a blocking question because of it, and its dialog lay over the dashboard for 17 minutes.
- GitHub gives 20 runners at a time and one run needs 28 jobs. With more than about four active pull requests the queue there is the limit, not this machine (PSI under 5 %, over 30 GB free all night). Options for the operator: a bigger plan, or runners of our own with protection against outside code.
- Real messages tested in a browser with one and four tabs: each arrived once, box empty after 41 to 60 ms. The POST fallback fired for nearly every message, because the server answers only after the delivery check (5 s); conv c39c changes that.
- Program starts: the native spawn call costs 27 to 33 ms each in the live server (97 % of the time around starts); median 158 starts a minute at night. #7269 moves about three quarters of them to a small helper process. Measure again after it is live (conv faa4).
- Idle tab: 93 requests a minute visible (was 235), 4 hidden (was 63). #7279 removes about 60 more.
- Use `pan ask --title … --option "label :: consequence"` for real questions to the operator: it stands in the Needs-you list with buttons and covers nothing. `pan ask <issue>` opens a dialog over the page.
- A review verdict does not reach a conversation that belongs to another issue (#7278 fixes it). Until it is live: after every review request, look for the verdict and pass it on.

## 2026-12-24, 08:25 local (operator awake)
- Operator: new product issues go through `pan start` with a plan and an agent, not through handoff conversations; make the pipeline faster instead of going around it (PAN-7326 measures where the time goes).
- Operator: **0.101.0 waits for the issue page fix (PAN-7324).** The tag v0.101.0 (9cf74392b) was pushed and its release run cancelled before anything was published. TODO: when #PAN-7324's pull request 1 is live and checked, ask the operator again; then move the tag to the new commit (docs/RELEASING.md, retag) and complete the 0.101.0 changelog block. The @overdeck/xbrief trusted publisher is set; npm wants one publish through it by 2026-12-26.
- The primary checkout's `main` has drifted since 2026-12-20 (167 ahead, 264 behind): PRDs of finished issues were not found. PAN-7324 point 5 repairs it.
- `pan reload` starts the new build with the old pan's launch code; a new start setting is missing until one plain `pan restart` from the primary checkout.

- 2026-12-24 09:14: PAN-7324 (#7327) is live. Checked in a browser on five issues (7198, 7201, 7311, 7138, 7326): plan, PRD, tasks and conversations are back.
- 2026-12-24 09:15: PAN-7326 measured where the time goes (115 issues the normal way, 66 in conversations). The largest difference is local gates while building: 28 against 8 minutes (median), because the work role lints and tests after every plan item. Not GitHub's queue, as this loop had assumed: its longest wait is 5 to 7 minutes per run. Follow-ups: PAN-7333 to PAN-7338.
- Learning: cancelling a CI run before a job has started leaves a pull request without a failed check, so GitHub calls it mergeable. Set it to draft until the run was started again.
- 0.101.0 is not published. The operator has been asked again (q-66726ef1) and has not answered yet; only an explicit yes starts it.

- 2026-12-24 12:20: the operator said yes to publishing 0.101.0. Release commit 8142bd534 (tested code fd006335d, plus changelog), tag v0.101.0 replaced at 12:30 while no package had the version yet, release run 51634784335.
- 2026-12-24 12:16: the operator keeps the restart notices in the top bar (PAN-7212): #7270 goes in, #7262 is closed.
- Learning: a browser check on the live dashboard must open issues by link, never by typing into the search. At 12:15 two typed ids became real conversations (PAN-7374).
- Rule since 11:30: every issue gets its xBRIEF plan before code, also in a conversation; one issue, one plan, one pull request.

- 2026-12-24 13:50: 0.101.0 is published. All six packages are latest on npm (xbrief through its trusted publisher for the first time), the GitHub release is out, a clean install starts and prints 0.101.0. From the tag (12:30) it took 80 minutes.
- Learning: the queue for local checks paused up to 10 minutes under outside CPU load; `quality_gate_cpu_bypass_minutes` is 2 on this machine since 13:16 (backup config.yaml.bak-20261224-cpu-bypass). Lasting fix: PAN-7382. PAN-7390: pan done looks for conflicts too late.

- 2026-12-24 14:10: the operator shuts the computer down at about 14:25 (travel). All active agents and the other project's conversation were told to commit, push and stop. Nothing new was started, no deploy is running. Live build: 49deaa84f.
- After the restart, in this order: (1) check that every agent resumed; reviews of #7391, #7392, #7393, #7394 and #7385 may need `pan review restart`. (2) Merge what is approved and green, then one deploy with #7376, #7386, #7393 and #7394. (3) PAN-7379 (list of agents, about 100 times cheaper) and PAN-7375 (click on pictures, the operator's wish) are built and need their pull requests. (4) Before the deploy tell conv-20261224-e393, it records the start.
- Waiting for the operator: nothing.

- 2026-12-25: on a phone hotspot Overdeck saturated the link with GitHub requests (262 at once after a start); the operator had to reboot and asked for a redesign: PAN-7396, #7397, built by hand in a conversation with them.
- 2026-12-26 12:48: the operator is on a full connection and asked this loop to take over. #7397 goes through the Overdeck review first, by their wish. It is a draft until conv-20261224-41cb has read its merge path. Value before the change (pan doctor github-quota, last hour at 12:52): about 1,560 calls, tracker-client 422, pr-cache 314, pipeline-membership 237, close-out 203. Compare after its deploy, which comes alone.

- 2026-12-26 13:14: main was red for 17 minutes. #7391 and #7386 were green alone on the 24th and failed together (a test mock lost execFile's promisified form); this loop merged #7391 with a two-day-old CI result. Repair: #7404, from cause to merge in 13 minutes. Learning: a CI result older than 90 minutes does not count when main has newer code; the branch merges main first.
- The Overdeck review and the second reader found seven real faults in #7397 after 2 earlier reviews; a big change to the merge path needs a reader who knows that path.

- 2026-12-26: live since 14:39: first page after a restart within 3.1 s of the server listening (goal 5), 102 requests instead of 418 (PAN-7369), agent lists 57 ms a minute instead of 1,797 (PAN-7379), pictures by click (PAN-7375). Live since 15:13: the network redesign (PAN-7396, #7397). Steady GitHub traffic 5 to 40 calls a minute instead of 60 to 170, but a start still makes about 800 calls in 5 minutes, as before; causes traced (close-out and membership forget everything at a restart, CI refill of 11 projects), next issue of conv-20261224-41cb.
- Decided: no faster Enter after the paste (#7418): 0.5 s is not worth a lost message.
- Learning: page checks on the live dashboard must refuse every request but GET, also the beacon at closing; four unread marks were lost that way. Two agents repaired the same red main twice: whoever starts such a repair must be named to the others at once.
- The order book 2026-12-19 is complete: 241 of 244 closed, 3 merged.

## 2026-12-26, 16:35 — at most 20 GitHub calls at a start (PAN-7436)

- The operator's budget: a few calls at a start, more than 20 is an alarm; fewest open connections. My 100 is void. Scope decided: what Overdeck sends by itself in 5 minutes; deliberate actions of people and agents are counted, never refused.
- Three independent designs (Astra 6.3 on Claude Code, Gemini 4 Neon on Antigravity, the author of #7397) agree: one pulse first, everything known on disk by the pulse's mark, patrols do not search, one connection, a budget at the door. Parts: PAN-7438, 7441, 7442, 7437, 7420, 7381, 7439, 7440.
- Learned: ask independent advisers BEFORE accepting my own target; and my page checks right after a start raise the count (an open issue page asks GitHub itself), so no issue page in the first 5 minutes of a measured start.
- Regression of #7397 repaired (#7427): "not known yet" counted as "has no pull request" for some minutes; only the display was wrong.
- Gemini runs only through Antigravity (PAN-7431). My lookup printed a key from config.yaml: never grep that file's provider lines, only named non-secret keys.

## 2026-12-26, 18:32 — first fair start, token audit

- Start 18:23 with a filled store (#7421, #7444): 400 calls of server and Deacon in 5 minutes (454 at 15:59, 578 at 17:19). The simulated start says 6 to 16: a made-up world that lacks what the real one has proves nothing. Rule: a simulated measurement must first reproduce the real number of today.
- Parallel parts of one epic that touch the same files collide after every merge (30 to 40 minutes each). Check all pairs with git merge-tree when they are planned, and fix the merge order at once.
- Token audit (7 days): the advisor re-reads every conversation at full price (owner decides), Overdeck raises the compaction limit to 1 M (PAN-7458), the memory hook runs twice and its facts are cut off (PAN-7461), recorded costs are 30 % too low (PAN-7459), sequencer every 30 minutes (PAN-7460), 24 K needless tokens at the start (PAN-7457).
- Page check after a restart found a contradiction at once (header "idle", page "Working for 21s"; PAN-7454). Keep doing it.
- A login in Claude Code restarts this session and stops its background jobs: run restarts detached (setsid nohup). Running agents take over the new account with their next request.

## 2026-12-26, 21:08 — starts at 90 calls, evening decisions

- Start 20:54: 90 calls of server and Deacon, 53 of them the start itself (173 at 18:23). Expected after #7500 and one refill: about 30; the rest needs PAN-7439 (one connection). The limit is switched on only when PAN-7496 is live.
- Rule for the budget: it applies to looking (reads nobody waits for); work is never refused, only counted per event.
- Operator's decisions: advisor only for planning and conversations (PAN-7479); left side with a folding menu and tabs (PAN-7480, mockup in the issue's workspace); the project page's box gets files, voice, @, $ and / (PAN-7493).
- "Needs you" showed three things nobody had to do; the operator asked why. Entries must name an action for a person, in words without git terms (PAN-7478, card of #7483).
- A test that counts back from the clock failed between 00:00 and 00:42 UTC and blocked every merge for 45 minutes (PAN-7475). Tests with times need a fixed clock.
- A claim of an agent ("already repaired in #7472") was wrong; I had passed it on. Check a claimed fix in the diff before telling the operator.
- My read-only test browser cannot sign in, so terminals and live updates fail there; use roterm.cjs for terminals before calling something broken.

## 2026-12-27, 00:00 — calls at a start, honest number

- Overdeck's own count (pan doctor github-quota): 74 automatic requests and 12 connections at 23:48 (79 and 41 at 23:05; 66 connections at 21:33; 178 separate gh programs in the afternoon). My "24 for the start itself" left out what happened during those minutes and was too kind; use the doctor's number from now on.
- The limit (PAN-7499) goes on only when a real quiet and a real busy start stay under 20 looks. 56 of the 74 count as looks today. Four causes, all in the server: test checks (PAN-7529), checks of commits (PAN-7532), state of main (PAN-7530), issue states (PAN-7531).
- Order: PAN-7522, 7529 with 7532, 7520, 7530, 7531, then a counted start, then 7499, 7527 (left-over agents), 7523 (merge, about 25 to 31 requests).
- A pass of the close-out closes at most 3 issues; the first pass after a start only reads. Due issues therefore need about 10 minutes after a restart; do not restart in between.
- Live since tonight: left side with tabs (#7505), project box with files and voice (#7504), advisor only for planning and conversations (#7485), Claude Code's own compaction limit (#7473), corrected costs (#7474), one connection (#7511).

## 2026-12-27, 02:10 — the goal for a quiet start is met

- Start 02:04, build f66379adb, nothing else going on: 11 looks, 0 work, 2 connections, none refused (454 calls in the afternoon). The last busy start (01:22, before #7542 and #7547) had 20 looks, 59 requests of work, 19 connections. One busy start with this build decides about switching the limit on (PAN-7499).
- Idle CPU of the server: 4.6 % of a core (goal 5 %, PAN-7176). Left: one short block a minute, folder lookups of 1,888 conversations (PAN-7548, #7549).
- My merge script merged onto a red main once (only a log upload had failed) and would have released a pull request held as draft; both fixed in the script. Better: use pan merge.
- Two agents on the same repair once more (PAN-7535): I had started a planner without telling the finder. Tell the finder before pan start.

## 2026-12-27 03:20 to 07:35

- **GitHub refuses a merge that would create a new version of a workflow file** (403, app without `workflows`, `gh` without `workflow` scope). It happens when `main` and the branch both changed the same file. A branch that already contains `main`'s version merges. So: of several pull requests that touch `.github/workflows`, merge one, then the next one merges `main` first. Overdeck told nobody for 80 minutes: PAN-7580.
- **Counted starts, PAN-7436:** quiet 13 looks (06:38), busy 25 (05:21, first reported as 16 because waiting agents hid looks: PAN-7570) and 22 (07:19). The limit (PAN-7499) stays off until a quiet start, a busy start and a busy hour each show none refused. Read the column "for what you or an agent did" together with the looks; a sudden shift between them is a counting fault.
- **For a counted busy start** hold a pull request whose tests are already finished; one with running tests does not merge at the planned minute.
- **Network faults at GitHub** turned four runs red without a failed test: uploads (#7545), downloads and checkouts (PAN-7556, PAN-7565). Rerun only the failed job, do not push.
- A stable wrong number in every retry (0.8678 in 13 tries, PAN-7487) is a real layout fault, not a flake.

## 2026-12-27 07:35 to 14:25

- **Operator, 11:32: "Only what I release".** The loop had started 12 unreleased issues because the machine was idle. Memory: `flywheel-starts-only-released-issues`. Allowed without a release: what the operator asks for, running work, a red main, the epic PAN-7436.
- **Counted starts:** busy 25 (08:35), 18 (10:00), with the operator at the dashboard 23 (11:16) and 32 (12:42), 16 (14:04). Three causes in a row were found only live (closed tickets asked again after a start, statistics, tree rows of an open tab). Since #7644 a start test with a merge, open tabs, 210 closed tickets and GitHub's messages counts looks by name, 20 at most. It found a new fault before it went live (PAN-7641). Learning: build the realistic test after the second live surprise, not after the fifth.
- **An estimate from one start is worthless.** Use the range of all counted starts, and split "saved" from "moved" and "chance".
- **Holding back a pull request (draft, then ready)** cost a second verification and review until PAN-7593.
- **A closing word before a foreign number** in a pull request text closes that issue again (PAN-7428). A pull request that does not say `Closes #n` leaves its issue open for ever (PAN-7574, PAN-7575).
- **Check a new page with real data and a live connection.** The pictures of PAN-7616 had no old issues, so "not known" on most rows was seen only live (PAN-7647). A read-only browser without `/ws/rpc` shows less than the operator sees; `rolive` in the scratchpad lets only reading messages through.
- **A contradiction between two texts on one page** ("Approved, 2 tests left" beside "In review") is what the operator reports as "why does it take so long".

### 2026-12-27, evening

- **Fill an order book with one command.** `pan orders add <book> <issue> <issue> ...` takes several issues; one command for each issue makes one commit on `main` each. Filling two books that way made 14 of 17 commits in one hour, and with them most of the difference between 110 and 179 automatic GitHub looks in that hour (measured in #7572). Only issues with prerequisites of their own need their own command.
- **A public listing needs a privacy page first.** overdeck.ai had none (#7694). Slack and Google ask for one, and the work agent for the Linear app found it, not the plan of the campaign.
- **The list of order books was covered by the open "Add issues" panel** (#7687): the operator was sent to a page and could not find what they were told about. Look at the page in the state the operator has it in before sending them there.
- **Before asking the operator, look whether the agent already has the answer.** The question about the name on the privacy page (#7694) was asked twice with different buttons, and the two answers contradicted each other. The pane and the last comment of the issue say it.
- **"After 21:36" was no condition.** A daily job runs in the old server as soon as it is due, so a restart after that time does not contain it (#7572). To count a start with a daily job in it, restart between the due time and the next check of the old server.
- **A restart waits for the newest tested commit, not for the newest commit.** With a merge every ten minutes the newest one is never tested; take the newest green run of `main`.
- **Browser tabs of finished work** filled the browser to 31 of 32 (#7711). **A settled conversation** stayed settled although it worked for four days (#7712).

### 2026-12-28, night

- **The limit for GitHub looks acts since 02:17** (#7499, build efbb532c; the way back is the build before it, f8c622081). First start: 14 looks, none held back.
- **Test a held change together with the current `main` before it is merged.** #7689 and #7681 were both green alone; together every project ended as "failed" on a first start.
- **Measure every part of a page by name.** "Everything within 5 seconds" was true for four parts of six; the other two came after 10 minutes or never.
- **Read which part of a split issue is merged before reporting.** Google Chat was reported as merged after part 1 of 6.
- 2026-12-28 11:05: **0.102.0 is published.** Tag on 90b93bc2a (09:07), release run 52311483166. All six packages are latest on npm, a clean install starts and prints 0.102.0. A first tag at 08:19 (876a3c4af) was stopped: two files that differed only in capital letters broke the desktop builds on macOS and Windows; nothing had been published. Since #7788 and #7791 lint refuses such names, and no version is cut without a green desktop build of the same files: run `pan release check` 30 minutes before.
- **An answer of the operator to an agent's question does not reach the Flywheel.** At 09:16 they approved a restart to agent-pan-7779, and nobody did it until 09:28. Agents tell conv-flywheel themselves.
- **A sign-in for an agent: give the direct link** `http://localhost:3011/m/browser?tab=<tabId>`. The normal view of an issue has no button "Web" (#7797).
- **Before a deploy that was approved for named fixes, look what else reached the same service since.** Three Google Chat parts had; the deploy went from the older commit.

## 2026-12-28 afternoon
- **0.102.1** (tag c93084fb5, 13:43) removes `dbus-next` (#7803). Before a cut in the release folder: clear `dist/dashboard`, the server build never does it (part of #7810); five old files there stopped the first try.
- **`pan release check` runs the full suite on this computer** until #7810 is merged. Use the CI run and `desktop-build.yml` by hand, then `pan release stable --skip-tests`.
- **The npm package had no `dist/hooks` from 0.97.0 to 0.102.1** (#7828): `pretest` built the CLI again before packing. The guard now checks the packed files. Lesson: check what was PACKED, not what was built.
- **"Built in" is out of sight for `npm audit`.** Whoever bundles a package has to audit the bundle too (#7824).
- **Saving tokens took a tool away nobody asked about** (#7457 started agents without Chrome; the operator met localhost links instead, #7838). Before something is switched off for everybody, ask what the agents used it for.
- **A bound from the Flywheel can cost users something:** "no plain transfer" would have taken saved passwords from KDE users. Ask what a bound breaks for people who update.
- **Numbers for the operator: proven or concluded?** I passed on "surely" for the double counted costs, only 1 percent was proven. Ask the finder for that before it goes out.
- overdeck.ai deployed 14:53 from af0349054be; way back: account 8fa980f0-0c68-4d78-8e1c-898cf8aa46a4, connect f9b0b998-835d-46cf-84af-acad92fa8c74.
- **0.102.2** (tag 3a3d7cdd4, 15:41; on npm 17:26): a real `npm install` prints 0 warnings. Highlights on GitHub now come from the changelog (`pan release notes --update vX.Y.Z`, #7851).
- **Large downloads of agents go into the hourly home backup** (24 GB blocked it for hours, #7835). Touch `.nobackup` in the folder before the download.
- **The processor of this computer reaches 90 degrees at a load of 1** (long limit already 72 W): the cooler is suspect. Few agents at once, no graphics card runs beside builds.
- **A second dashboard read the real access file** and tried to close real tickets (#7850, merged). Test homes need their own access.
- Sign-in codes of overdeck.ai live 15 minutes: load a fresh one at every tick while the operator is away.

### 2026-12-28, evening

- **Google Chat works from a free personal account (PAN-7721).** A Workspace account is not needed: a personal account can make the app, and its visibility is locked to the maker. Proven live: a second personal account that is on no list can use the app in a space where the maker added it, cannot find it through "New chat", and never sees private answers or cards. The app can download uploaded pictures and PDFs itself; files without a mention do not reach it.
- **A test app that is live answers in every space where its maker mentions it.** During the check the app was added to a second space by a mention. A recorder for a live check needs a list of allowed spaces from the first minute, not after the first surprise.
- **Pages for sign-ins open in the operator's own Chrome.** Localhost links for sign-ins annoyed the operator; PAN-7838 changed the rule and the agents' texts.
- **Sign-in on overdeck.ai (PAN-7872).** The old callback turned every GitHub hiccup into "sign-in failed" and logged nothing. Now it repeats safe steps, names the reason, and keeps one line per failure for 7 days. The command line cannot read stored Worker logs; the check needs the Cloudflare page.
- **Ask what a measured setting depends on before calling it fixed.** The processor's power limit looked fixed at 72 W; `thermald` moves it all the time.
- **Large downloads under the home folder block the hourly backup.** 24 GB of model files held it for hours. Put a `.nobackup` file into such a folder before the download.
- **Costs counted twice (PAN-7841).** The automatic correction took out only entries that transcripts on this computer prove; the rest needs older copies of the logs. State a sum as proven only for the entries that were compared.

### 2026-12-29, night

- **Comments become laws (PAN-7924).** Of 1,797 rules in code comments, 130 concern decisions of the product; an agent had made 119 of them, the operator 3. 13 are no longer true, 42 only in part, and several contradict the operator's recorded wishes. Before an agent says "XYZ is forbidden", it looks for who decided it and whether it is still so. A comment that says "the operator wants" without a place where they said it proves nothing.
- **Two readers work for such reviews:** a cheap model sorts out what only describes behaviour, a strong one checks origin and truth in the history. The first keeps about 28 percent, not the 5 to 20 that the instructions asked for; plan for that.
- **Agents still write after their last message.** I combined the results while one reader was correcting its evidence, and told the operator a wrong number. Combine only after every reader has reported.
- **Each plan has a documentation item, and still the pages drift** (PAN-7929): 41 gaps in four days, because several tickets change the same page one after another. One of them made a sentence of the privacy policy untrue. A change of who sees what needs a look at the policy in the same ticket.
- **Google Chat is switched on for the operator's dashboard** (overdeck-connect from 7f356a81c34, way back: delete `GOOGLE_CHAT_CLIENT_ID`; before it version 0a882431-311c-464c-94ef-b8caf7dd84d3). overdeck-account from 7f356a81c34, version 1638c4db-9e63-4d95-b8e9-e1616732a22c, way back 412c28f1-323c-40e8-8934-89a80591bdf7.
- **A red main by a flaky test holds back a restart for half an hour.** Set the restart script on the newest commit again instead of running the old one once more, and have the test's cause repaired at once (PAN-7920).

## 2026-12-29, day

- **Every Vitest run judged the gate queue with 2 slots instead of the 6 that are set** (PAN-7471). Inside Vitest's `globalSetup` the import of the config always throws, and a `catch` turned that into the default. Seen when finished agents waited at a CPU pressure of 1. Lesson: a queue with idle hardware is a fault; read `queue-board.json` (`taken`, `slots`) before calling it load, and repeat the failing read in the same runtime, not in a similar one: `tsx` gave 6, the test runner 2.
- **Needs-you rows of the Deacon appeared and went only after a restart** (PAN-7974). A cleared row that stays is worth a replay of the stored events: the fold was right, so the live way was wrong.
- **Two records of "parked"** (PAN-7962, open): the loop writes `.pan/parked.md`, the pickup gate reads only the label `parked`. Until it is repaired, set the label too.
- **An approval from an older page left the files out without a word** (PAN-7966). A live check has to go to the last step, here the answer that names the words in the picture; "waits", "loaded" and "sent" were all green while the picture was lost.
- **An answer nobody sees is not delivered** (PAN-7990, PAN-8000). The live check of the day before counted a reply in a folded thread as passed. Look at the page as the person does who asked.
- **TestFlight builds 4 to 10 were never offered to anybody**: each waited for Apple's encryption answer. "Upload succeeded" is not "available". After an upload, look at the build's status in App Store Connect.
- **The privacy text was checked against the code before publication, and two of my own sentences were untrue.** Give the words to the agent that knows the code before asking the operator.
- **The operator loosened the start rule** (memory `flywheel-starts-what-it-recommends`): what I would recommend, I start, and say so.

## 2026-12-29, evening

- **Walk the path of a new user before a release, on a project made for it.** The run-through of PAN-8021 with a tiny project found four things that no test had: Overdeck's own install made a lock file that then blocked the start (PAN-8058), comments in `projects.yaml` were lost and missing tracker and gates showed up too late (PAN-8059), and every workspace held a copy of the settings with keys (PAN-8064). The second run then went through with one press on Start.
- **Put a defect into the trial on purpose.** Only that shows that the merge refuses a moved branch and that the review sends work back.
- **The same place in two reviews in a row means the rule is wrong, not the code** (PAN-8058). A simpler rule (never change where an install runs, act only when no lock file exists at all) passed at once.
- **Two approved pull requests that touch the same files:** check with `git merge-tree` before both run their tests, send the older one first and hold the other as a draft. #8052 lost an hour to two conflicts before I did that.
- **Subtract the plan files before you question the size of a pull request.** Of 1317 added lines in #8057, 625 were `.pan/`.
- **Planners of dependency tickets leave 5 to 11 GB of trial installs each.** Tell them to delete the copies as soon as a result is in.

## 2026-12-30, night

- **A comparison with the mockup in a real browser before each merge paid for itself seven times** (PAN-8025 to 8030, 8032). It found what review and tests had passed: a question that was put aside and gone, a second press that sent a message twice, about 100 requests a second while the server was away, titles that did not open although the card said "click open", and an app terminal below the screen.
- **Why the branch's own tests missed them:** they pressed the button that works instead of the title, scrolled before they looked, and never counted requests. These sentences go into the ticket of every following part.
- **A pull request that repairs a red main must say "Repairs main" in its text**, or the hold on merges holds the repair too (PAN-8067, PAN-8076).
- **A new advisory turns main red without a change of ours.** The way is an exception with a proof for each advisory and an end date, not a version younger than 7 days.
- **Large foundations wait for a release that is about to go:** Electron 45 (#8075) and Effect 4.2.2 (PAN-4551) stay drafts until 0.103.0 is out.
- **The clean-up of settings copies visits only registered projects.** I looked for the setting names, never the values, to find the four files that were left.

- 2026-12-31: a message that `pan tell` saves for a stopped agent was never delivered on resume; the only reader is `pan monitor`, which no agent runs (PAN-8371). Until that is live: after a resume, check the transcript for the message and send it again.
- 2026-12-31: compare what I say is open with `list_pending_input`. Two questions were not in the operator's list (PAN-8359, PAN-8361).
- 2027-01-02: a browser test that gives the first page of a fresh dashboard 5 s turns main red by chance; the repair belongs in the shared wait for all tests, not in one test (PAN-8498 was too narrow, PAN-8511 did it).
- 2027-01-02: before I call a red main job a flake, compare its measured value with earlier runs (18, 18, 18, then 33) and read the uploaded trace; a repeat passed, and the cause has a ticket (PAN-8521).
- 2027-01-02: a second Deacon notice for the same agent is a fault, not a repeat: a restart asked again for the review of a closed ticket (PAN-8523).
- 2027-01-02: for code that goes to another maintainer, compare the diff with the newest words of that person before it is sent: only the named function, no extra checks, no extra repairs.
