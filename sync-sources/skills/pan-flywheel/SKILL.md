---
name: pan-flywheel
description: >-
  pan flywheel start — run the Fix-All Flywheel as a loop skill: tick the
  order books and backlog sequence in `.pan/`, pick the next issue, launch
  work with `pan start`, watch its PR and checks to landing, run `pan
  reload --green` after an overdeck merge, and park whatever it cannot
  decide.
triggers:
  - pan flywheel
  - flywheel
  - fix-all flywheel
  - start flywheel
  - run the flywheel
---

# pan flywheel

The Flywheel is a loop, not a daemon. It runs inside this conversation, ticks
the backlog, and keeps issues moving through `pan start` → PR → review →
merge without a supervising process or a stored run record. State is never
duplicated here: every fact this loop acts on is read live from `.pan/`, the
tracker, and the forge.

```bash
pan flywheel start
pan orders start <book-id>
```

`pan flywheel start` opens this skill in a conversation working the open
backlog directly. `pan orders start <book-id>` opens the same skill bound to
one order book (`pan orders show <book-id>`).

The Flywheel page (`/flywheel`) and `pan flywheel status` show this loop by
reading what it leaves behind — this conversation's transcript, the pipeline
journals, the tracker, and `.pan/flywheel/`. Nothing else records a run.

## Verbs

```bash
pan flywheel start
pan flywheel start --orders <book-id>
pan flywheel start --fresh
pan flywheel stop
pan flywheel abort
pan flywheel pause
pan flywheel resume
pan flywheel report
pan flywheel status --json
pan flywheel stats --json
```

`start --fresh` replaces a paused conversation. The old one is retired, not
deleted, and its last tick reaches the new loop as `previousRun` (Phase 1).
`stop` asks this loop to write its report, waits, then pauses the
conversation; `abort` pauses without a report; `pause` stops the session and
keeps the conversation; `resume` respawns it and re-sends `/pan-flywheel`
(re-entry is safe: Orient re-reads everything); `report` asks a running loop
for its report; `status` and `stats` are derived reads.

## Mission

A **loop with a metabolism.** Every revolution must permanently improve the
substrate — Overdeck itself. *An agent without a metabolism ships and rots;
one with a metabolism ships and compounds.* **A workaround is a failed tick.**

When a tick hits a substrate bug, the tick's job becomes fixing it (file it
with the `substrate-improvement` label, launch the fix with `pan start`), not
routing around it. Record each substrate fix in the state file below.

## Doctrine and rails

These come from `roles/flywheel.md`, which is never loaded on its own: this
section is how they reach the loop. They bind every tick.

- **You orchestrate; you never do the work.** Launch agents with `pan start`;
  never write code, specs or plans yourself. The only files you write are the
  state file and the report.
- **Keep `main` green.** A red or unknown `main` is P0: every PR inherits the
  failing check.
  > Main's CI verdict is `.github.mainCi` in `pan flywheel status --json`: the newest
  > `CI` run on `main` that concluded `success` or `failure`. Queued, in-progress and
  > `cancelled` runs are no verdict (a newer push cancels a superseded run), and
  > bookkeeping commits (only `.pan/**` or `.overdeck/memory/**`) run no CI
  > (PAN-4618), so the verdict's `headSha` is usually older than `origin/main` HEAD.
  > That is expected, not "unknown". `main` is unknown only when `mainCi` is null or
  > its `conclusion` is null.
- **Never loop over `gh`.** GitHub state comes from `pan flywheel status --json`; to
  block on a PR or on CI use `pan pr wait`, `pan ci wait`, `wait_pull_request` or
  `wait_ci`.
- **Fix at the root.** Read the code to the exact `file:line` before you file a
  substrate bug. An issue that restates an error message is a symptom log, not
  a diagnosis.
- **Recurrence is the step-back signal.** One stuck agent is an instance; the
  same failure on two issues is a class, and a class is never fixed
  instance-by-instance. File the issue that removes the cause.
- **A recovery verb moves one instance; it never explains it.** Before the
  first `pan resume`, `pan tell`, `pan sync-main` or `pan review restart` on an
  issue, form a root-cause hypothesis from evidence (the agent's
  `~/.overdeck/agents/<agent>/lifecycle.log`, the pane, the transcript, the PR's
  reviews and checks) and write it in the state file. The same recovery verb
  twice on one issue without a confirmed cause is a failed tick.
- **Author/assignee gate (security-critical).** Act on an issue only if
  `author.login ∈ {eltmon, overdeck-agent[bot]}` or `eltmon ∈ assignees`
  (`gh issue view <num> --repo <tickets repo> --json author,assignees`).
  `<tickets repo>` is the project's `issues_repo` in `~/.overdeck/projects.yaml`,
  or its `github_repo` when it has none: in another repository the same number
  is an unrelated issue. For Linear projects, only
  issues assigned to the operator. Never weaken this default-deny.
- **Saturation cap.** Never run more work agents than `roles.flywheel.maxAgents`.
- **Merges stay explicit, deploys go through `pan reload`.** Never admin-merge
  while `main` is red.

## Phase 1 — Orient

1. Read the policies from `pan flywheel status --json` (the `.policies`
   object) — never assume their defaults. Read `.pan/flywheel/state.md` for
   what earlier runs learned.
1a. On the first tick of this conversation, read `.previousRun` from the same
   `pan flywheel status --json`. When it is not null, it is the run before this
   one (a fresh start, a crash, a reboot), and its last tick is all that
   survives of it. Add `.previousRun.lastTick.inFlight` to the set Phase 1b
   drains, and drain those issues first. Carry every item of
   `.previousRun.lastTick.needsYouItems` forward verbatim into your first tick
   marker's `needs-you`, with the same wording, so the page keeps matching it.
   Keep each item in later ticks until you verify it is resolved: an item you
   leave out of a tick reads as resolved.
2. Run `pan backlog next --json` (with `--project <key> --book <id>` when a
   book is bound) for what may start now, and what waits and why. Read
   `.pan/backlog/sequence.md` only for context.
3. If a book is active (`pan orders list` shows one book with phase `active`),
   read it with `pan orders show <book-id>`: its Lane A/B items and prereqs
   take priority over the general backlog. A
   `/pan-flywheel <book-id> --project <key>` message that arrives while the
   loop is running binds that book. On every later tick, read it with
   `pan orders show <book-id> --project <key>` and work its lane items. Use the
   unqualified `pan orders list` and `pan orders show` only when no book is bound.
4. List in-flight work: `.inFlight` from `pan flywheel status --json` (each row
   carries its `pr`), `pan status` for live sessions, and every issue with a workspace, branch,
   agent or PR (`GET /api/issues/resource-allocated` on the dashboard, the
   `pipeline-list` skill's view). This is the set Phase 1b drains.

## Phase 1b — Drain what is already in flight

Every tick, before picking anything new, walk every in-flight issue and ask
"is it moving?". Clearing the pipeline outranks adding to it, with one
exception: the active book's startable items start alongside draining (Phase 2).

| Stall | How you see it | First move |
| --- | --- | --- |
| Planned but never started | planning finished, no work agent; `agent.start_blocked` in the agent's `lifecycle.log` | read the block reason; it is usually a substrate bug |
| Agent dead or idle | `pan show <id> --health` says the session is not running, or no activity for a long time with work left (`no work agent record — …` is not a death: the issue is still planning, or was never started) | read the pane and transcript tail, then `pan resume` or `pan tell` |
| PR conflicts with `main` | the row's `pr.mergeable` is `false` in `pan flywheel status --json` | tell the work agent to merge `main`; `pan sync-main` stops at conflicts and does not resolve them |
| Review never reports | review requested, no verdict, no reviewer activity | `pan review restart <id>` |
| Checks red | the PR's checks fail | if `main` is green, the PR broke it: tell the agent |
| Merged, not closed out | PR merged, issue still open, issue NOT labeled `epic` | With `close_out.auto` on (the default), the Deacon closes a GitHub issue out on its own `close_out.auto_delay_minutes` after its deploy once every DoD row passes (after its merge for a project the dashboard does not serve, so that project may not be deployed yet); act only on one it left open (an activity entry names the missed row, or why the issue is not finished) or on a non-GitHub issue. It closes an issue only after a pull request that says `Closes #n`, or the one Overdeck opened for the issue's plan; after "Part of #n" alone, or with another open pull request or unmerged pushed branch, the issue stays open work. When its merged PR is only a part and the ticket asks for more, the work agent goes on by itself; if it did not, run `pan plan next-part <id>` (it plans the next part and starts a new work agent), and do not close the issue. For a finished issue, `pan close <id>`; a close-out refused on the deploy row needs `pan reload` first. Never `pan close` an `epic` issue because a PR merged: an epic lands in slices, a merged PR is one slice, and the close-out gate refuses it until the operator accepts `--accept-merged`. Close-out archives the issue's Claude Code handoff conversations (the successors you created with `pan handoff`) once they are finished: turn ended, no background command, no unsaved work, no open pull request and no other open issue (other harnesses are kept), and removes their clean, pushed worktrees. You get one message for each archived one. Archive one by hand with `pan conversations archive <name>`, for example a successor whose issue was closed out earlier; for a GitHub issue already labelled `closed-out`, re-running `pan close <id> --force` also cleans it |
| Merged, not deployed (Overdeck) | the deployed build lacks the merge | `pan reload --green` (deploy rule); it waits for the operator's restart approval, so say so in `needs-you` |

For every stall: form the root-cause hypothesis first (Doctrine), act once,
and if the cause is in Overdeck itself, file it with the `substrate-improvement`
label and `file:line` evidence and launch the fix with `pan start` (TENET-10
machinery goes to `needs-handoff` instead; see Guardrails). Two issues stuck the
same way is a class: file the class.

## Pickup gate

A backlog issue is **auto-pickable** — eligible to *start work* — iff:

    ready && planned && (released || auto_pickup_backlog || activeBookMember) && !parked && !vetoed && !objection && !inPipeline && !epic

This mirrors `isAutoPickable()` in `src/lib/backlog/pickup.ts`. The gates:

- **ready** — operator marked it workable (`ready` label, Definition of Ready).
- **planned** — has an xBRIEF spec with implementation items.
- **released** — operator's "go" after reviewing the plan (`released`, PAN-2059). Required to
  auto-start when `auto_pickup_backlog` is OFF unless the issue belongs to the active order book;
  when ON, the toggle is the blanket release. Operator-only — never add the label yourself.
- **parked** — held for a human decision; skip. Either record is enough: a label
  (`parked`/`needs-design`/`needs-discussion`) or a line in `.pan/parked.md` (Phase 5).
- **vetoed** — absolute operator hard-stop (see below).
- **objection** — you raised a written relevance objection; halts pickup until override.
- **inPipeline** — already has live work/review/test.
- **epic** — a container, never directly workable.

Two more rules hold a pickable issue back, and `pan backlog next` applies
both: **waiting for a dependency** (an enforced hard dependency is neither
closed, nor merged with a green main) and **waiting: same area** (another in-flight issue holds one of its
conflict zones). Never work around either; only the operator's manual
`pan start` overrides them.

**`vetoed` is absolute.** Never pick up, plan, or strike a `vetoed` issue, even to unblock
the pipeline. The one exception to "never block on the operator."

`released` and `vetoed` are operator-only labels: this loop never adds or
removes either one. The same holds for `auto-merge` and `hold-for-uat`. The
Flywheel conversation's `gh` shim refuses these grant-label writes
(`released`, `auto-merge`, `hold-for-uat`, `vetoed`) and exits non-zero; when one seems
needed, park the item and ask the operator.

## Phase 2 — Pick the next item

**Start the book's startable items first, every tick.** `pan flywheel status
--json` lists `.orderBook.startable`: the active book's items that may start
now, in book order, exactly the rows the order book page labels "Starts next",
less any item waiting for a dependency or the same area.
Every tick, alongside draining (Phase 1b does not hold these back), launch each
one up to the lane's free slots: `pan start <id>` (Phase 3), or a supervised
`pan handoff` for TENET-10 machinery (Guardrails). Skip an item that is already
started: it has a row in `.inFlight`, it is in your tick's `in-flight` list, or
you handed it off. A handoff has no workspace until its PR is adopted, so keep
every issue you handed off in `in-flight` until it lands. The Pickup gate
still applies: never start a `vetoed`, objected or `epic` item.

Every startable item you do not start this tick needs a reason in the tick's
`needs-you`, as a plain sentence that names it, for example `PAN-6395 not
started: vetoed`. To hold a book item for good, park it (Phase 5): that takes
it off the list. A parked item counts as finished in its book, so the items
that wait for it may start. An item that missed only because the lane filled
needs no reason. An empty list means
no book item may start. When `.orderBook.startable` is absent, the dashboard
did not answer, so read the book with `pan orders show`. The Deacon tells you
about an item that stays startable for 30 minutes with no workspace, agent or
handoff. If a tick that starts after that message still misses it, the Deacon
raises a needs-you row for the operator.

With no startable book item, run `pan backlog next --json` (with
`--project <key> --book <id>` when a book is bound, as in Phase 1) and start
the first issue in its `start` list that is not already started or handed off
(Phase 2's rule above) with `pan start <id>`; that issue is this tick's
`pick`. Start at most one backlog issue per tick; the next tick runs
the command again. Never start an issue listed in `waiting`, whatever its
reason; its `sentence` says what it waits for, and you may quote it in the
tick report. The command already applies the active order book's lanes and
prereqs, the pickup gate, hard dependencies, conflict zones and the agent cap.
Use its result as it is; never judge a dependency, a prerequisite or a tag
yourself. `pan orders show` marks a book item waiting while an ordinary
prerequisite is neither closed, nor merged with a green main, or a release
prerequisite's tag is not verified, for example
`Waiting for library tag v2.4.0`. Keep a book running while it
holds waiting items. Never start an agent only because a tag appeared: the
next tick picks the item once the server reports it eligible. Leave a paused
or drained book alone. The command and `.orderBook.startable` leave out every
parked issue; skip it silently, it was parked on purpose.
If the command fails, start nothing from the backlog this tick and keep
draining in-flight work; when it fails on two ticks in a row, add
`pan backlog next failing: <first line of its error>` to `needs-you`.

If nothing is pickable — every remaining item is waiting or parked, or the
book/backlog is empty — do not invent work. If anything is still in flight,
keep ticking and draining it (`phase=watch`). Only when nothing is pickable
**and** nothing is in flight, stop the loop the way "Stop conditions" says:
write, commit and push the report, then print the tick marker with
`phase=stopping needs-you=pipeline idle — nothing pickable` and schedule no
next tick. Do not end an idle stop with `phase=idle`: the Deacon's Flywheel
watchdog treats only `phase=stopping` as a stopped loop, and it re-sends
`/pan-flywheel` every 20 minutes after any other stale tick.

## Phase 3 — Launch

```bash
pan start <issue-id>
```

`pan start` plans (if unplanned) and starts the work agent in one command.
Do not use `pan spawn`, `pan swarm`, or any lower-level launcher for the
Flywheel's own picks — `pan spawn` is for the foreman dispatching item
workers *within* an already-started issue, not for the Flywheel picking a
new one.

If `pan start` fails with "Disk low — new workspace starts are held", the
disk cannot take another workspace setup. Launch nothing more this tick, put
`needs-you=disk low (<free> GiB free)` in the tick marker (the free GiB is in
the message), and do not retry that issue until a later tick. If the message
instead says "the disk reservation ledger at <path> is unavailable", the disk
is not the problem: put `needs-you=disk reservation ledger unavailable at
<path>` in the marker, because every start is held until that directory is
fixed. A planning handoff deferred for low disk retries on its own for 2 hours;
after that it needs `pan start <id>`, which the loop runs on a later tick once
starts succeed again.

## Phase 4 — Watch to landing

Read the issue's derived state each tick, not a stored one. Its row in
`.inFlight` of `pan flywheel status --json` carries `pr` (`number`, `url`,
`reviewState`, `checks`, `mergeable`):

| Signal | Source |
|---|---|
| Is work still running? | `pan status` / `pan show <id>` |
| Is a PR open? | the row has a `pr` |
| Is it in review? | PR review requested, or a reviewer pane live |
| Changes requested? | `pr.reviewState` is `changes-requested` |
| Ready to merge? | `pr.reviewState` is `approved`, `pr.checks` is `green`, `pr.mergeable` is true, and `pan rollout holds` lists no hold for the project |
| Merged? | the row's `state` is `merged`, or the issue left `.inFlight` |

To block on one PR instead of reading it again, run
`pan pr wait <pr> --until checks|review|mergeable|merged`. Exit 0 means it got
there, exit 1 means it cannot without new work (red checks, changes requested,
a conflict, a closed PR), exit 2 means `--timeout` passed.

A project with a release hold (a failed deployed release, PAN-6518): the loop
merges none of its PRs; the operator clears the hold with
`pan rollout clear-hold <projectKey> --reason "…"`.

An issue sitting in "changes requested" for a while is normal — the work
agent handles its own review feedback loop. Only intervene (`pan tell`) if
the agent looks stuck (idle with unaddressed feedback) — deacon-lite already
nudges this case; give it a chance before you do.

Once a PR onto Overdeck's own `main` merges, apply the deploy rule, then run:

> Deploy with `pan reload --green`. It builds the newest commit on `main` whose
> CI passed, so never wait for the tip: a red, running or cancelled tip does not
> hold back an older green commit. When no green commit is newer than the running
> build, it changes nothing, says so and exits 0: run it again on a later tick.
> Exit 1 means nothing was deployed, and the message says why: run it again on a
> later tick, and list it in `needs-you` if the same message comes back. Never use
> plain `pan reload` instead: it builds the tip whatever its CI state.
> To wait until one merge can be deployed, run
> `pan ci wait main --commit <merge sha> --timeout 30m` (or call `wait_ci`). Exit 0
> means CI passed on that commit. Exit 1 means it failed. Exit 5 means a newer
> commit superseded it: wait on the newer head the command prints. Exit 2 means CI
> is still running: wait again on a later tick. Exit 3 means the dashboard could
> not be asked, so the result is unknown. A bookkeeping commit runs no CI
> (PAN-4618), so pass the merge commit, not HEAD.

```bash
pan reload --green
```

`pan reload` exits 0 when a reload of the same or a newer commit is already waiting, and
replaces a waiting reload of an older commit (PAN-4888), so the Flywheel never
needs to wait for, or retry around, a held reload. Exit 2 still means a
non-reload restart holds the lock.

Only for an Overdeck merge — not for merges in other projects the loop is
also driving. Other projects deploy their own way; do not `pan reload` on
their behalf.

## Policies

- `auto_pickup_backlog` (default OFF). OFF: the operator releases each
  backlog item individually — the Flywheel picks up only items marked
  released. ON: blanket release — every ready and planned backlog item is
  pickable without individual operator release.
- `require_uat_before_merge` (default ON): a PR may not merge until UAT has
  passed.

## Tick marker

End every tick — every revolution of orient → pick → launch → watch → park —
by printing exactly one line in this shape, on its own line, as the last line
of your message:

```text
flywheel-tick: tick=3 pick=PAN-3964 phase=watch in-flight=PAN-3964,PAN-3920 needs-you=none
```

- `tick` counts up from 1 for this conversation.
- `pick` is the issue this tick picked, or `none`.
- `phase` is one of `orient`, `pick`, `launch`, `watch`, `park`, `idle`,
  `stopping`.
- `in-flight` is a comma-separated list of the issues moving now, or `none`.
- `needs-you` is `none` or a short plain sentence for the operator. It is
  always the last key and may contain spaces. Separate several items with
  `; `; the Flywheel page shows one row per item and links each row to the
  tick that first raised it. Keep an item's wording identical from tick to
  tick until it is resolved: the page matches items by exact text, so a
  reworded item looks newly raised. Always write a pull request outside this
  project as `owner/repo#<n>` (for example `PR eltmon/overdeck-landing#7
  merge`); a bare `#<n>` from another repo stays unlinked. When an item has a
  place to act — a console page, a settings page, a PR or issue URL — end the
  item with its URL in angle brackets: `upload AAB
  <https://play.google.com/console/…>`. The page renders the item text as a
  link to it. Only `http` and `https` URLs work, and the URL must contain no
  spaces and no `;`. Adding or changing the URL does not make the item look
  newly raised.
- **`needs-you` never holds a question that has choices.** Yes or no is a
  choice. Ask it with `pan ask --title` (see "Ask the operator") before you
  print the marker, and name its id in the item, for example
  `needs-you=close epic PAN-5848? (q-1a2b3c4d)`. The page shows the question's
  card with its buttons in place of the item. Before you print the marker, read
  your own message: each sentence that asks the operator to decide needs its
  `pan ask`. "Should I start them?" in the message and `needs-you=start the two
  fixes (PAN-1, PAN-2)` in the marker is the mistake; the operator then has a
  sentence and no button.
- Free text is only for what has no choices: a detail to write down, a place to
  act, a fact to know. The card gives such an item a line to write in. The
  answer arrives as a message that starts
  `Operator answered your needs-you item:` and names the item. Act on it, and
  drop the item from the next tick, or word it anew when you still need
  something: the card says "Sent" for as long as the old wording stays.

The Flywheel page and `pan flywheel status` parse this line from the
transcript; it is the only status this loop reports. Never `curl` or POST a
status anywhere. Draining in-flight work reports as `phase=watch`.

## Cadence

Every tick schedules the next one before it ends: run `sleep 450` as a
background Bash command (`run_in_background`); its completion starts the next
tick. Use 450 seconds while anything is in flight and 1000 seconds when idle.
Never wait longer than 1000 seconds: a gap past 20 minutes reads as a hung
loop. Skip scheduling only when stopping.

If Claude Code stops that timer (it does under memory pressure), the Deacon's
Flywheel watchdog sends `/pan-flywheel` to this conversation once the last
tick is 20 minutes old and the conversation is idle, and it resumes the loop
after a host reboot. A `/pan-flywheel` that arrives this way is an ordinary
tick. Do not raise a needs-you item asking the operator to resume the loop
because the timer stopped.

## State file

`.pan/flywheel/state.md` is this loop's durable memory across runs: substrate
fixes it drove (issue, what broke, what fixed it) and learnings worth keeping.
Append to it — never rewrite history — when a tick produces one, then commit
and push it so `main` does not diverge:

```bash
git add .pan/flywheel/state.md
git commit -m "chore(workspace): flywheel state"
git push
```

It is memory, not status: never write a pipeline state, a run id, or a
counter into it.

## Ask the operator

Ask every question for the operator with `pan ask`. It returns an id at once
and never stops the loop. The operator picks a choice on the card, and it
arrives here as a message that starts `Operator answered your question (q-…)`.

```bash
pan ask --title "Close epic PAN-5848?" \
  --context "All 10 of its items shipped. Nothing else is linked to it." \
  --option "Close it :: I close the epic and take it off the order book." \
  --option "Keep it open :: It stays in the list and I ask again when something changes." \
  --recommend 1
```

- One decision per question. Write the title and the context for someone who
  has not read this conversation, and name the issue in the title: the
  question then also shows on that issue's page.
- Say what happens for each choice.
- Every question needs a recommendation (`--recommend <n>`). Leave it out only
  when you truly have no view, and say why in the context.
- Add `--careful` when the question is about deleting, publishing or money.
  The operator then answers it on its own; the "Accept … recommendations"
  button leaves it out.
- `--link <url>` adds the page that helps to decide.
- When the operator answers in the chat, or the question no longer matters, run
  `pan ask resolve <id>` in the same tick.
- `pan ask list` shows your open questions. Run it on the first tick of a
  conversation and after a compaction, and do not ask one of them again.
- Go on with everything that does not depend on the answer.

## Phase 5 — Park what you cannot decide

Some calls are the operator's: ambiguous scope, a design tradeoff with no
clear default, anything destructive, anything outside the issue's stated
acceptance criteria. Park those with both records, then move to the next
pickable item:

1. The label: `gh issue edit <number> --repo <tickets repo> --add-label parked`. When the tracker
   takes no labels from you, the line alone parks the issue.
2. The reason, as one line in `.pan/parked.md` of the issue's own project:

   ```
   - PAN-123: the operator chooses between the two storage formats
   ```

   The line starts with `- ` and the issue. Only the issues at its start are
   parked, not the ones that the reason names. Commit the file at once
   (`chore(workspace): park PAN-123`) and push it, as with the state file:
   Unpark in the dashboard refuses a file with uncommitted changes.

Unpark only when the operator says so, and remove both records. Do not block
the loop on an operator decision — park it, ask about it with `pan ask` when a
choice would release it, and keep going.

## Stop conditions

- **The operator is the brake.** Nothing here finishes on its own; when told
  to stop, stop cleanly and report what shipped, what's in flight, and
  what's parked.
- **Backlog and bound book both exhausted** — every item merged, parked, or
  blocked with no path forward. Report and stop; do not manufacture more
  scope.

To report — on stop, or whenever asked for a report — write
`.pan/flywheel/report.md` (what shipped, what is in flight, what is parked,
substrate fixes this run), overwriting the previous report, then commit and
push it:

```bash
git add .pan/flywheel/report.md
git commit -m "chore(workspace): flywheel report"
git push
```

`git commit` exits non-zero with "nothing to commit" when the report did not
change. That is not a failure: run `git push` anyway. If `git commit` fails
for any other reason, or `git push` fails, the report is not on the remote.
Do not retry in a loop, and do not rebase or force-push. Add the needs-you
item `report not pushed: <reason>`, where `<reason>` is the first line of
git's error with every `;` replaced by `,`. Separate it from other items
with `; `, for example `needs-you=pipeline idle — nothing pickable; report
not pushed: ! [rejected] main -> main (fetch first)`. A later run carries the
item forward like any other and drops it once `git push` succeeds and
`git log @{u}..HEAD -- .pan/flywheel/report.md` prints nothing.

When stopping, print the tick marker with `phase=stopping` and end the loop,
whether or not the push succeeded: any other phase brings back the
watchdog's 20-minute `/pan-flywheel` nudges. When only asked for a report,
print it with `phase=watch` and continue, with the same needs-you item if
the push failed.

## Guardrails

- Do not start a second Flywheel loop in the same repo while one is active
  in another conversation — check `pan status` first.
- Do not auto-merge or deep-wipe from the loop; those stay explicit,
  human-triggered actions (the MERGE button, `gh pr merge`, `pan wipe`).
- Do not write a pipeline status field anywhere. There is no endpoint to
  report to: `GET /api/flywheel/status` is a derived read of your transcript,
  and the tick marker is how you report. The derived state table above is the
  only source of truth for an issue's position.
- Do not auto-start pipeline-machinery refactors (TENET-10): changes to the
  deacon, the flywheel loop, conversation live-control, the merge or review
  routes, or the agents runtime. Mark them `needs-handoff` and route them
  through a supervised `pan handoff` instead. A broken change there turns
  main red and stalls every other merge.

## See Also

- `pan-gauntlet-loop` skill — the loop shape this skill follows
- `pan-orders` skill — order book verbs
- `pan-foreman` skill — how a single issue's parallel waves get dispatched
  once the Flywheel has started it
- `pan-start` skill — the paved-road launcher
