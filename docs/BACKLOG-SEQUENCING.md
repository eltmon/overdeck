# Backlog Sequencing

The backlog sequence (`.pan/backlog/sequence.md`) ranks the open backlog and stores its dependency and conflict-zone model. PAN-6394 landed the schema, the write door and the correction routes; PAN-6395 made pickup respect the model, with wait reasons; PAN-6398 builds an order book from an epic in build order. PAN-6396 put the model on the Backlog page: why each issue waits, the focus map and the corrections.

## Status

| Part | Status |
| --- | --- |
| Schema v2 (zones, one stored edge form, no `informs`), the write door's canonical form, cycle refusal, the result file, the sequencer prompt and role file | **Live** (PAN-6394) |
| `GET /api/backlog/sequence` returns edges and zones; the map does not draw a dismissed edge | **Live** (PAN-6394) |
| Three correction routes: `POST /api/backlog/sequence/dependency`, `/zone-membership`, `/zones` | **Live** (PAN-6394) |
| Pickup enforcement, wait reasons (`blocked-by` / `zone-busy` / `no-slot`), effective zones from a plan's `files_scope` | **Live** (PAN-6395) |
| The Backlog page: the shared list at full size, wait reasons in words, the focus map, the corrections and the code-area editor | **Live** (PAN-6396), see "The Backlog page" |
| The backlog Home panel (pipeline first, then what starts next, then what waits and why), built as the shared list in `components/backlog/list/` | **Live** (PAN-6397); its Waiting rows read each node's `wait` (PAN-6396) |
| A book from an epic's sub-tree (pickup-order ordering, reduced prereqs, zone serialization, preview) and the prereq reasons on the Orders page | **Live** (PAN-6398) |
| One sequencer per project (`sequencer-<projectKey>`), issue body files, the backlog `.gitignore`, per-project auto-trigger, the `project` route parameter and the Backlog page project picker | **Live** (PAN-1999) |

An enforced hard dependency that has not landed, or a conflict zone another in-flight issue holds, now keeps an issue from starting automatically: `pan backlog next`, the Flywheel and automatic work dispatch all apply both (see "Enforcement points"). A manual `pan start` never refuses for either; it prints a warning. The sections below describe the model from the parent strategy ([`.pan/drafts/pan-6393.md`](../.pan/drafts/pan-6393.md)) and the implementation brief ([`.pan/drafts/pan-6395.md`](../.pan/drafts/pan-6395.md)).

## One sequencer per project

Each registered project has its own sequence and its own sequencer (PAN-1999).

- **Agent id.** `sequencer-<projectKey>`, for example `sequencer-overdeck` or `sequencer-mind-your-now` (`sequencerAgentIdFor` in `@overdeck/contracts`). Every id that starts with `sequencer-` is a singleton runner, so `normalizeAgentId` leaves it unchanged. The old global id `sequencer-runner` stays a recognized singleton, but nothing spawns it. A finished legacy run is reaped before the next spawn. Pausing is per project: `pan pause sequencer-<projectKey>`.
- **Membership.** A project's manifest holds the open issues whose prefix resolves to that project (`resolveProjectFromIssueSync(ref, labels)?.projectKey`), which honors `issue_prefix`, `issue_prefixes` and the key-derived fallback.
- **Backlog dir.** Every backlog file lives in the plan home's `.pan/backlog/` (`backlogDirFor(projectRoot)` in `src/lib/backlog/sequence-io.ts`). For a polyrepo project with `pan_records.repo` that is the records sub-repo. `sequence.md` is committed. The scratch files `manifest.json`, `examined-manifest.json`, `order-key.txt`, `examined-order-key.txt`, `sequence-result.json` and `bodies/` are not: each spawn writes a `.gitignore` listing them, and `pan backlog write-sequence` stages only `sequence.md` and that `.gitignore`.
- **Issue bodies.** Each spawn writes every open issue's body to `bodies/<ISSUE-ID>.md`, inside the untrusted-text envelope, from the dashboard's issue read model (`src/lib/backlog/backlog-scratch.ts`). It deletes the bodies of issues no longer open. The sequencer reads these files, never `gh issue view`, so projects on Linear, GitLab or Jira can be ranked.
- **Automatic passes.** The auto-trigger maps each issue delta's ids to project keys and keeps one debounce per project. An automatic pass runs at most every 4 hours per project, counted from the last pass, also a pass a person started. The time of the last pass is read from disk (`lastSequencerPassAt`: the later of the mtime of `examined-manifest.json` and `startedAt` of the `sequencer-<key>` agent row, without a start that failed), so the pause also holds across a dashboard restart. Changes inside the pause collapse into one pass at its end, unless there is a reason to run early (`earlyPassReason`, `src/lib/backlog/early-pass.ts`). The check runs 30 seconds after an issue change and needs a readable sequence. An early pass runs for an urgent open issue the sequence does not rank: priority 1 or 2, or a label `blocks-main`, `critical`, `urgent`, `p0`, `p1` or `p2`, and not parked, vetoed or in the pipeline. It also runs when nothing is left to start, in two forms: nothing can start, nothing waits for a slot and an unranked issue passes the pickup gate; or a check saw something left and now none is startable, waiting or in the order book (once each time the list runs out). Waiting issues alone start no early pass. An early pass still keeps 30 minutes from the last pass. The dashboard project gets automatic passes as before, including its first (creation) pass. Any other project gets an automatic pass only once its `sequence.md` exists, so its first sequence comes from an operator starting a pass on the Backlog page. Only one automatic pass spawns at a time. An empty project backlog is logged, not raised. While the project's tickets are still being read from GitHub, no pass starts: the trigger logs one line and tries again after 5 minutes, and there is no reason to run early (`TicketsNotReadError`, PAN-7682). A repository that GitHub does not let this account list is not waited for.
- **One pass per project at a time.** A second pass for a project whose pass is still running is refused with "already running" before any file is written. A run still in status `starting` 10 minutes after it started, with no work activity, is a failed start (`start-stalled`, PAN-6982): the next spawn reaps it and retries.
- **Routes.** `GET /api/backlog/sequence`, `/forecast` and `/sequencer-status` take `?project=<key>`; `POST /api/backlog/sequence/regenerate`, `/clear` and `/zones` take body `project`. An unknown key answers 404. No key means the dashboard project. The sequence and status answers name the resolved `project`. While no pass runs, the status answer's `failure` carries `{ reason, at }` for a start that never reached running and that no pass has followed (PAN-6982), and the Backlog page shows "Sequencer failed to start: <reason>"; otherwise it is `null`. Regenerate answers 409 `sequencer_already_running`, 409 `tickets_not_read` while the project's tickets are still being read from GitHub (opening the project reads them now), 422 `empty_backlog` for a project with no open issues, and 400 when no project resolves. The issue-keyed edits (gate, planning, dependency, zone membership) and `GET /api/backlog/issue-state` use the issue's own project. A dependency between two projects answers 400 (`from and to belong to different projects.`). `GET /api/backlog/next` keeps its own project resolution.
- **Pickup.** Automatic work dispatch reads the issue's own project sequence (`pickupConstraintForIssue`), so once a project has a sequence, its dependencies and zones hold that project's automatic starts.
- **Dashboard.** The Backlog page has a project picker kept in `?project=<key>`. A project home's backlog panel reads its own project's sequence.

## The model

### Hard dependency: order

"A unblocks B" means B must not start until A has landed. It is stored as one edge, `{ from: A, to: B, type: 'unblocks', source, confidence }` — edges are the only stored form; `dependsOn` is a derived mirror, never an input on a version 2 document (see "Version rules" below).

An edge's source is `github-ref` (the issue body says `depends on #N`, `blocked by #N` or `requires #N`), `operator` (the operator added or dismissed it), or `ai-inferred` (the sequencer's own analysis, confidence 0–1). An edge is **enforced** when it is not dismissed and either its source is `operator` or `github-ref`, or its confidence is at least `ENFORCE_CONFIDENCE` (0.7); `isEnforcedEdge()` in `src/lib/backlog/types.ts` is the one place that decides this. The operator can reject a dependency: the rejection is stored as an operator edge with `dismissed: true`, and the write door then drops any non-operator edge with the same `from`, `to` and `type` so the sequencer cannot bring it back (canonicalizeSequence step c, below). The enforced `unblocks` edges must form no cycle; the write door refuses a document that has one (see "Cycle refusal").

**Live:** the storage, the enforced/dismissed rules, the cycle refusal, and pickup. The blockers of an issue X are the `from` of every enforced `unblocks` edge whose `to` is X or an epic that contains X at any depth (`unsatisfiedBlockers()` in `pickup.ts`). A blocker is satisfied when it is not a node, or when it is closed, or merged with a green main that contains the merge (see [When a blocker releases its dependents](#when-a-blocker-releases-its-dependents)); a parked or vetoed blocker is not satisfied, and the wait sentence names it. Closed is read from the shared issue service (`liveOrderIssueLookup`); an issue closed longer ago than `issues.closedWindowDays` has no row and reads as open, so a stale sequence can hold a dependent until the next sequencer pass drops the closed node.

### When a blocker releases its dependents

**Live** (PAN-8314). A ticket may start when each ticket before it is **closed, or merged with a green main that contains the merge**. The operator decided this on 2026-12-31. It replaces decision M-1 of PAN-6395 ("satisfied means closed"), and in order books the rule of PAN-7353 that the merge alone is enough. Backlog pickup, order books, the Flywheel, the automatic start and the pages all ask the same function.

`judgeBlockerLanding()` in `src/lib/orders/blocker-landing.ts` gives the **landing** of a merged ticket. Only `landed` releases:

| Landing | When | Wait sentence |
| --- | --- | --- |
| none | Not merged, or not known. Only the closed ticket releases. | `Not startable yet: PAN-A must land first.` |
| `main-checking` | No finished check of main contains the merge yet | `Not startable yet: PAN-A is merged and main is being checked.` |
| `main-red` | The newest check of main contains the merge and failed | `Not startable yet: PAN-A is merged and main is red.` |
| `main-unknown` | Overdeck knows no result for main | `Not startable yet: PAN-A is merged and it is not known whether main is green.` |
| `more-to-land` | The ticket lands in parts: another pull request is open, a pushed branch has commits that are not merged, the close-out found something open, or no merged pull request finishes the ticket | `Not startable yet: PAN-A is merged in part: <what is open>.` |
| `taken-back` | A commit on main reverts a merge of the ticket. It ends when that commit is reverted, or when a pull request that finishes the ticket merges with it or after it. | `Not startable yet: the merge of PAN-A was taken back.` |
| `landed` | None of these, and a green commit of main contains the merge | |

- **Once green, always green.** When main was green with the merge in it, a later red belongs to a later change and holds nothing back. The dashboard keeps this in memory; after a restart it looks for a green commit again.
- **A repository without checks.** When nothing checks main, the merge is enough.
- **Where it comes from.** `src/dashboard/server/services/blocker-landings.ts` reads the settled pull request listing, the CI states of main that the dashboard holds, the outlook of the automatic close-out and the local git refs. It sends GitHub nothing; see [GITHUB-STATE.md](GITHUB-STATE.md#reading-the-state). `readBlockerLandings()` (`blocker-landing-source.ts`) answers in the dashboard. The Deacon and the CLI ask `GET /api/backlog/blocker-landings?issues=<ids>`. Without an answer there is no landing, so only the closed ticket releases.
- **What keeps the closed rule:** epics, parked tickets, tickets that were reopened after their close-out, tickets that span repositories, and a repository with so many open pull requests that the listing may be cut.
- **GitLab.** Overdeck keeps no state of a GitLab main. Backlog pickup waits for the close there, and an order book releases on the merge alone (`releasesOnMerge` in `merge-landing.ts`).
- **A merge that is taken back** never stops a ticket that has started. Its row and "Why it waits" say that the ticket before it was taken back. A closed blocker stays satisfied.
- **Conflict zones** do not ask this. A zone is free when the work in it has merged or closed.

### Conflict zone: mutual exclusion in time, not order

Issues in the same zone must not be in flight together; there is no "first" and "second" by logic, only by whoever starts first. A zone is a named group, not a pairwise edge — ten issues in one zone would otherwise be 45 edges.

The zone catalog is the top-level `zones: [{ id, title, paths, source }]` array; `id` is kebab-case, `paths` are globs, `source` is `operator` or `ai-inferred`. A node carries its own `zones: [{ zone, source, confidence, excluded? }]`. The sequencer's own guess is `source: 'ai-inferred'`; an operator entry (`source: 'operator'`, optionally `excluded: true`) always wins over an ai-inferred entry for the same zone, and a pass never changes an operator entry.

**Live:** the catalog and node storage, the write door's preservation and cleanup rules (D-2, D-3, step e), the three correction routes, and pickup. `effectiveZones()` in `pickup.ts` decides which zones control an issue, in catalog order:

1. An epic has no zones.
2. When every top-level item of the issue's plan that is not cancelled has a `files_scope`, the zones whose `paths` overlap that scope (source `plan`) replace the sequencer's guesses.
3. When only some items have one, those plan zones are added to the `ai-inferred` entries at confidence 0.7 or more.
4. Without a plan scope, only those `ai-inferred` entries count.
5. Operator entries are added, and an operator `excluded` entry removes its zone.

`ai-inferred` entries below 0.7 that are not effective are shown as suggested zones (`suggestedZones()`) and hold nothing. The plan is the workspace's spec when the issue has a workspace, otherwise the newest spec in the main plan home.

An issue **holds** its effective zones while its work has started and not landed. Work started means the issue has a workspace **and** a work-agent directory (`~/.overdeck/agents/agent-<id>`) or an open PR on `feature/<id>`; a workspace that only planning created holds nothing, so a planned issue that no work agent has touched is still a candidate. Landed means the PR merged or the issue closed. The merge comes from the dashboard's last settled PR listing (`peekPullRequestIssueIds()` in `pr-listing.ts`, no process spawned); when no listing has settled (a cold start, a CLI process, a polyrepo wrapper, a GitLab project), landed falls back to closed and the zone is held until close-out.

### Epic containment: membership only

A `contains` edge (`from` = epic, `to` = child) says the child belongs to the epic. It never orders anything and never blocks anything. Build order among children is stated with `unblocks` edges between the children, never through containment. The write door drops a non-operator `unblocks` edge between an epic and its own member, at any depth, in either direction (FR-30, canonicalizeSequence step d2) — this is the fix for the live PAN-2642/PAN-570 contradiction the parent PRD found (an epic both containing and blocking the same issue).

**Live today:** storage, the membership computation (`epicMembers()` in `sequence-canonical.ts`), and the epic/member edge prohibition.

### `informs` edges are removed

The edge type is deleted. The parser drops an `informs` edge from a document of any version, before validating the rest of the edges (D-4) — a document that still has one is never refused for it, the edge is simply gone from the parsed result. A version 1 document's `dependsOn` pairs become `unblocks` edges on upgrade (see "Version rules"). The sequencer prompt and role file no longer use the word.

**Live today:** all of it.

### Rank and pickup order

Rank is priority — what is most valuable next if nothing held it back — not the position a person is shown. The write door renumbers every rank to 1…N with no ties and no gaps on every write, both paths: sort by `rank` ascending, then `score` descending, then issue id ascending, and assign by position (canonicalizeSequence step f). To insert a new issue between rank 16 and 17, the sequencer submits `16.5`. This also fixes [#3498](https://github.com/eltmon/overdeck/issues/3498) (86 ranks shared by more than one node in the live file).

**Live:** the renumbering and pickup order. `pickupOrder()` in `pickup.ts` puts blockers before their dependents. An issue's own key is `[promoted ? 0 : 1, rank]`; its effective key is the smaller of its own key and the effective keys of its open, not parked, not vetoed dependents (priority inheritance), so a rank-50 blocker of a rank-1 issue starts before an unrelated rank-2 issue. A cycle (possible only through an epic) terminates: the remaining nodes are appended in key order. The forecast's waves, lanes and cohort follow the same order and constraints.

### Selecting what starts

**Live** (PAN-6395). `selectStartable()` in `src/lib/backlog/pickup.ts` is the one pure function that decides. It takes the active order book's items first (in Lane A then Lane B order, without parked, closed, vetoed, epic, unknown or work-started items, each allowed by `evaluateOrderDispatchEligibility`), then the auto-pickable backlog in pickup order, and for each candidate:

1. **`blocked-by`** when it has an unsatisfied enforced blocker.
2. **`zone-busy`** when another in-flight issue, or one started earlier in this selection, holds one of its effective zones.
3. **`no-slot`** when the slots are full.
4. Otherwise it starts, and its zones count as held for the rest of the walk.

The slots default to `roles.flywheel.maxAgents` minus the workspaces whose work started and has not landed. The book's lane occupancy uses the same derived-state set as `orderBook.startable` and the dispatch gate. `pickupConstraint()` judges one issue alone, without slots, and an issue never blocks itself. Each wait reason has one sentence (`describeWaitReason()`):

- `Not startable yet: PAN-A must land first.` (several blockers: `PAN-A and PAN-B`; a parked blocker adds `, and PAN-A is parked`). A merged blocker has [a sentence for its landing](#when-a-blocker-releases-its-dependents).
- `Not startable yet: PAN-H is working in <zone title>. It starts when PAN-H lands.`
- `Not startable yet: every agent slot is in use.`

The pickup facts (closed, landed, work started, plan scope) come from `buildClassifyLookups()` in `lookups.ts`; `src/lib/backlog/pickup-input.ts` gathers the sequence, the lookups, the book and the slots. The routes read them fresh on every request; the per-issue constraint caches them for 5 s and drops the cache when `sequence.md` changes.

### Parked

An issue is parked when either record says so (PAN-7962):

- **A label:** `parked`, or the older `needs-design` and `needs-discussion` (`hasParkedLabel` in `pickup.ts`).
- **The file:** a list item in `<planHome>/.pan/parked.md` of the issue's own project that starts with the issue, such as `- PAN-123: why` (`src/lib/backlog/parked-list.ts`). An issue that only the reason names is not parked. Several issues can share an item: `- PAN-1, PAN-2: why`.

A wrong hold costs a wait that the page shows; a missed one starts work that somebody set aside. So no reader may ask only one of the two. The automatic close-out is the exception: it acts on merged work and compares the labels on GitHub.

**In an order book a parked item is terminal.** The book can finish, and an item that waits for it as an ordinary prerequisite may start, although the work is not done. A blocker in the backlog sequence is different: a parked blocker still holds its dependents.

**Park** (`parkIssue` in `parked-list-add.ts`, through the same route) writes one of the two records. `githubIssueWrite` decides which:

| Answer | Park |
|---|---|
| refused as `elsewhere` or `unknown` | refused with that reason: another dashboard acts on the issue, or the check failed and can work later |
| refused as `kept` or `other` | the line: Overdeck never labels this ticket |
| may write, a GitHub issue | the `parked` label; a failed `gh` command refuses Park, and no line takes the label's place |
| may write, not a GitHub issue | the line |

**Who parked (PAN-8472).** An agent's line ends with `[parked by agent <name> on <date>]`. Anything without the mark counts as a person's: a label alone, and every older line. So a missing record keeps the issue parked. An agent's park always writes that line, with its reason, also where the label is set, and writes nothing over a person's hold. A person's park removes the mark. The mark guards against mistakes, not against an attacker, who could edit the file. The caller is a person when the request speaks for the operator or a teammate and names no `agentId` (`parker-of-request.ts`). `pan parked add <id> --reason <text>` and `pan parked remove <id>` go through the same route and send `OVERDECK_AGENT_ID`.

A person's line is `- <ID>: parked in the dashboard on <date>`, appended to the file. It is committed and pushed by `commit_project_artifacts`. A file with uncommitted changes gets the line too, because a missed hold starts work that somebody set aside, but then nothing is committed. A `note` in the answer names the file and says why the change is not committed or not pushed. A refused Park answers 409 before any other label of the request is written, so an objection stays.

The turn **Never** (`POST /api/backlog/sequence/gate`) is recorded in `sequence.md`, and the `vetoed` label shows it on the ticket: a label that cannot be written is a `note` of a successful answer, while **In order** and **First** remove the label before the sequence changes and answer 409 when the issue keeps it.

**Unpark** (`unparkIssue` in `parked-list-remove.ts`, through `POST /api/backlog/sequence/labels`) removes the `parked` label and then the line, and commits by the project's `commit_project_artifacts`. An agent takes off only what an agent parked; else the answer is 409, "a person parked it, so only a person can take it off the list", before the label is touched. It answers 409 with the reason, and the issue stays parked, when an older label is there, the file has uncommitted changes or changed meanwhile, or the label cannot be removed. A `note` in the answer says that the change is not committed or not pushed.

## Enforcement points

- **`GET /api/backlog/next`** (query `slots`, `project`, `book`) returns `root`, `sequence` (`ok`, `absent` or `invalid`), `sequenceError`, `book`, `slots`, `inFlight`, `start` (each with `issue`, `rank`, `size`, `source`, `title`) and `waiting` (each with `issue`, `reason`, `sentence`, `title`). An unknown project or book answers 404.
- **`pan backlog next [--slots <n>] [--project <key>] [--book <id>] [--json]`** prints that selection.
- **The Flywheel skill's Phase 2** starts the book's `orderBook.startable` items, then at most one backlog issue per tick from `pan backlog next`'s `start` list, and never an issue it lists as waiting. `orderBook.startable` in `pan flywheel status --json` leaves out a book item a dependency or a busy zone holds back.
- **Automatic work dispatch** (`decideAutonomousWorkDispatch`) refuses with code `blocked-by-dependency` or `zone-busy` after the release check, so a planned issue whose planning finished does not auto-start its work agent while it waits.
  - **What releases an issue here:** the `released` label, Auto-pickup, membership in the active order book, or planning started with auto-start. Membership is read from the plan home's `.pan/orders/` (`activeOrderBookIssues`, PAN-6965). Only a book in phase `active` counts: a draft, queued, archived or finished ready book releases nothing.
  - **Extra limits on a release by the book alone** (code `book-waiting`, PAN-6965): the book's prerequisites and pause (`bookStartRefusal`), its lane, an active conversation already on the issue, and `autonomousPickupHold`: a veto or epic recorded only in `sequence.md`, work already started, and the agent cap `roles.flywheel.maxAgents`. A limit that cannot be read holds the issue.
  - **Trigger:** one issue's change to `in_progress`. It never walks a book to look for work; the Flywheel loop does that.
  - **It starts nothing today.** The gate runs only in the Deacon process, which does not load the tracker's issues, so it refuses every issue with `labels-unavailable`, whatever released it. The Flywheel loop is what starts order-book items.
- **`GET /api/backlog/issue-state`** adds `constraint` (the wait reason, or null) and `constraintSentence`. The top of the issue shows it as a sentence, for example "It waits for PAN-A (Building).", on every tab, and a start of a planned issue names it and asks first (see "Why it waits, and Plan ahead" and "Start" in [ISSUE-VIEW.md](ISSUE-VIEW.md)). It also has `condition`, the sequencer's condition of the issue, or null, and `constraintUnread` (PAN-8078): true when the wait could not be checked, because `sequence.md` is invalid or the check threw. `constraint` is null then and says nothing, so a start asks first. A project without a `sequence.md` is checked: nothing waits there, and `constraintUnread` is false.
- **`pan start`** never refuses for a dependency or a zone. It prints one warning line: a planned issue starts anyway; an unplanned one is planned, and its work agent then waits, so the line says to run `pan start` again after planning.
- **`GET /api/backlog/sequence`** adds `effectiveZones`, `suggestedZones`, `verdict` and the PAN-6396 fields (see "The Backlog page") to each node, and `GET /api/backlog/forecast` builds its waves and lanes from the same constraints.

### An epic's sub-tree becomes an order book

Live (PAN-6398, brief: [`.pan/drafts/pan-6398.md`](../.pan/drafts/pan-6398.md)). `planBookFromEpic` in `src/lib/orders/from-epic.ts` is a pure function; every fact is injected. It runs these steps in order:

1. **Members.** Every issue reached from the epic over `contains` edges, at any depth (`epicMembers`). Each goes to exactly one bucket, first match wins: not a sequence node (skipped `not-in-sequence`), an epic itself (skipped `nested-epic`; its own children are already members), closed (skipped `closed`), vetoed (skipped `vetoed`), otherwise kept. A parked member is kept.
2. **Cycle check.** A depth-first search over `hard()` (the unsatisfied enforced blockers of an issue, including blockers inherited from edges into its epic ancestors, from `unsatisfiedBlockers`) from every kept member. A cycle refuses with `dependency cycle: A → B → A`. The write door already refuses enforced cycles, so this only catches a cycle made through an edge into an epic.
3. **Order.** `pickupOrder` filtered to the kept members. No other ordering code exists, so a member waits for every member it depends on, even through an issue outside the epic.
4. **Reduce.** A member's dependency prereqs are its `hard()` blockers minus any blocker another of its blockers already reaches.
5. **Serialize zones.** Walking the order, a member that shares an effective zone with the previous member holding that zone also waits for it, unless it already reaches it. There is no second reduction.
6. **Split.** A kept member already in the target book is skipped `in-target-book`; one in another non-complete book is skipped `other-book` with its `bookId`. Both still took part in steps 3 to 5.
7. **Items.** The written members in order, `position` from 1, each prereq with its reason from `buildPrereqReasoner` (`src/lib/orders/prereq-reason.ts`): `dependency` for an enforced edge from the prereq to the issue or to an epic containing it, else `zone` for the first shared zone in catalog order, else none.
8. **External prerequisites.** Every prereq of a written item that is not written and not already in the target book, with `inEpic` and the items that need it.
9. **Skip sentences**, one per skipped member.

**Route.** `POST /api/orders/from-epic?project=<key>` (`src/dashboard/server/routes/orders-from-epic.ts`, scope `operate`, fenced for isolated agents). The body is `{ epic, bookId?, name?, dryRun }`. A dry run returns the preview and writes nothing; `dryRun: false` returns the same preview with `written: true` and the `bookId`. The write is one `createBook` (when no `bookId`; the name is `name`, else the epic's title, else its id) and one `addItems`. Every item goes to Lane A with `reVerify: false`, numbered after the book's existing Lane A items. Like every dashboard order write, the route does not commit. Status codes:

- **400**: `epic is required`, `give bookId or name, not both`, `dryRun is required and must be a boolean`, or a body that is not a JSON object.
- **404**: `Order book not found: <id>`, or `PAN-X is not in the backlog sequence` when the epic is neither a node nor the `from` of a `contains` edge.
- **409**: `Order book <id> is archived; unarchive it first`, `No backlog sequence for this project`, `The backlog sequence could not be read: <error>`, the cycle message, and `Nothing to add from PAN-X: <skip sentences>` when no member can be written (no book is created). An unknown or archived book refuses the dry run too.

**Callers.** `pan orders add-epic <epic> [--book <id>] [--name <name>] [--dry-run] [--project <key>] [--json]` prints the preview and, after a real write, commits the orders directory that the route wrote (under the project's registered `path`, not an `issue_routing` path). The MCP tool `add_order_book_epic` calls the same route; its `dryRun` defaults to false. In the dashboard, "Add to order book" on an issue with the `epic` label or an `[EPIC]` title prefix opens a preview dialog for each book and for `+ New book…`, and writes only on confirm. A parent without the label or prefix keeps the single-issue menu; the CLI and the MCP tool still work for it. When the dry run finds no children, the dialog offers the old single-issue add.

**Orders page.** A row waiting on an unmet prereq says why: `after PAN-P (dependency)`, `after PAN-P (same area: <zone title>)` or `after PAN-P`. The page derives the reasons in the browser from `GET /api/backlog/sequence` through the same `buildPrereqReasoner`; while that request is pending or fails, the note keeps the plain text. For a merged prereq the landing takes the place of the reason: `Waiting for PAN-P (merged, main is being checked)`. The status label is the word of the issue; the reason `Waiting for PAN-P` stands under it and names why PAN-P is one (PAN-8028).

**Parallel limit.** A new book keeps `createBook`'s parallel limit of 1. Every item has its prereqs, so the order is safe at any limit, but raising it is the operator's cost decision: `pan orders set <id> --parallel <n>` or the stepper on the Orders page.

## The Backlog page

**Live** (PAN-6396). `src/dashboard/frontend/src/pages/BacklogSequencerPage.tsx` composes the shared table of Project Home (`components/backlog/list/`, `PipelineSection`) with the parts in `components/backlog/page/`. The approved mockup is `docs/design/mockups/backlog-page` (page A, Lines). The browser decides nothing about pickup: `nodePickupDetails()` in `pickup.ts` sends these fields per node, from one index and one pickup order.

| Field | Meaning |
| --- | --- |
| `place` | 1-based place in pickup order among the issues that are neither epics nor in flight. It is the `#` a person sees; the stored rank is not shown. |
| `line` | 1-based place among the issues that only a free agent slot holds back, else null. |
| `wait` | The `blocked-by` or `zone-busy` reason, judged as if every issue had a slot, so never `no-slot`. An issue that only waits for a slot stays in **Starts next** with its number in line (operator decision with the mockup). `verdict` still says `no-slot`, as `pan backlog next` does. |
| `bookHeld` | The active order book's own lane or prereq rule holds it back, however many slots are free. |
| `blockers` | The enforced blockers that are neither closed nor landed, an epic's included, also for an issue that is not pickable yet. |
| `landings` | The landing of each blocker that has one. |
| `takenBack` | The blockers of a started issue whose merge was taken back. |
| `heldZones` | Its effective zones that another issue holds or takes first, with that holder. |
| `frees` | The waiting issues that nothing but a slot would hold back once this issue lands. An issue held by an order book's own rule is not counted. |

The answer also has `slots: { inUse, free }`.

- **Three parts** (PAN-8038). The head has **What starts next** (`/backlog`), **Forecast** (`/backlog?view=forecast`) and **Order books** (`/backlog/orders`, `pages/OrderBookPage.tsx`). A change of part keeps the project. See [ISSUE-VIEW.md](ISSUE-VIEW.md#backlog-one-head-three-parts-pan-8038).
- **An issue opens in the drawer** (PAN-8032). A row, a lane row, a forecast block and a map box call `openIssueFromClick`, and the page stays as it is. **Decide** opens the Overview, where the objection stands. The page has no side panel: its sentences and corrections are "Why it waits" in the Overview of every issue.
- **The focused answer.** `GET /api/backlog/sequence?issue=<ID>` answers for the project of that issue and keeps only the issue, its epics, its blockers and guesses, the holders of its areas and the issues that wait for it (`src/lib/backlog/issue-slice.ts`), so the browser words it as it does from the whole answer. An unknown issue gets empty lists. `?project=<key>&choices=1` answers `{ choices: [{ issueId, title }] }` of the ranked issues, for the picker of **Must land first**.
- **Words.** `list/rowStatus.ts` words a row, `page/whyNotRunning.ts` the sentences of "Why it waits". Both take "where the other issue stands" from the lane or the group that issue shows in.
- **Map.** The full map has the address `/backlog?project=<key>&map=<ID>` (`components/backlog/backlogMapAddress.ts`). It shows the whole epic of the issue, or with **Only &lt;ID&gt;** the issue alone. **Back to the list**, another part, another project and a press on a fact clear the parameter; an issue that is not ranked shows the list. `page/focusGraph.ts` picks the boxes: one issue with its blockers, dependents and zone-mates, or one epic with its children. `DagRenderer` draws them through its `rows` prop (`xbrief/dagRows.ts`): top to bottom, wrapped to the width, with a lane of its own for each line that passes a row, so no line crosses a box. A zone is a band and an epic a frame, never lines.
- **Corrections.** `page/useSequenceEdits.ts` calls the three correction routes. A dependency from the sequencer or an issue body is dismissed, so no pass brings it back; one the operator added is removed. Undo shows only for the operator's own entries, because a write drops the sequencer's copy.
- **Reads.** The page adds no polling. Its lanes read the entries that the sidebar keeps fresh (`useDeckProjects({ poll: false })`).
- **What is running.** Until the server's first scan of the project after a restart ends, `/api/issues/resource-allocated` lists the issues with a live agent, and the rows of the last scan before the restart, marked as old (PAN-7251). When no such list is stored, only the first. `page/runningIssues.ts` therefore adds every running issue from the live issue states that has no feature, so an issue left out of the backlog always shows in a lane. Before either source has answered, and while the project is not scanned (`ProjectData.scan`) and no issue is known, the page says that it is still reading, or that what is running is not known when the scan failed. While the lanes are read, they are held: each issue stands in the lane where this browser last showed it, and the true lanes show in one step. The lanes do not wait for the sequence, although it also names the project of the page: until it answers, each remembered row says its title and word from the live issue states, or dimmed from what this browser last showed ([Rows keep their places](ISSUE-VIEW.md#rows-keep-their-places-while-a-page-reads-pan-8285)).

## The version 2 schema

```json
{
  "version": 2,
  "project": "overdeck",
  "generatedAt": "2026-12-20T00:00:00Z",
  "model": "claude-opus-5-5",
  "pass": "incremental",
  "openCount": 2,
  "zones": [
    { "id": "dashboard-server", "title": "Dashboard server", "paths": ["src/dashboard/server/**"], "source": "operator" }
  ],
  "nodes": [
    {
      "issue": "PAN-1",
      "rank": 1,
      "size": "M",
      "importance": "high",
      "score": 90,
      "condition": "ok",
      "dependsOn": [],
      "zones": [{ "zone": "dashboard-server", "source": "operator", "confidence": 1 }],
      "why": "Foundation for the write door.",
      "gate": "auto",
      "planning": "auto"
    },
    {
      "issue": "PAN-2",
      "rank": 2,
      "size": "S",
      "importance": "medium",
      "score": 70,
      "condition": "ok",
      "dependsOn": ["PAN-1"],
      "zones": [],
      "why": "Depends on PAN-1.",
      "gate": "auto",
      "planning": "auto"
    }
  ],
  "edges": [
    { "from": "PAN-1", "to": "PAN-2", "type": "unblocks", "source": "operator", "confidence": 1 }
  ]
}
```

`EdgeType` is `'unblocks' | 'contains'` — no `'informs'`. `SequenceEdge` gains an operator-only `dismissed?: boolean`. `SequenceNode` gains `zones: ZoneMembership[]`. `SequenceDoc` gains the top-level `zones: SequenceZone[]` catalog. `SEQUENCE_VERSION`, `ENFORCE_CONFIDENCE`, `ZONE_ID_RE`, `isEnforcedEdge()`, `compareIssueIds()` and `withDependsOnMirror()` are exported from `src/lib/backlog/types.ts`.

## The write door

`writeSequenceMd()` (`src/lib/backlog/sequence-io.ts`) is the only writer of `sequence.md`. Every call runs through `canonicalizeSequence()` (`src/lib/backlog/sequence-canonical.ts`), in this order:

| Step | What it does | Path |
| --- | --- | --- |
| (a) | Keep the prior file's operator edges, dismissed ones included | Sequencer only — `mergeOperatorState()`, called when the prior file parsed |
| (b) | Keep the prior file's operator zones and zone entries (plus a prior ai-inferred zone a kept operator entry still names, D-3) | Sequencer only — `mergeOperatorState()` |
| (c) | Drop a non-operator edge with the same `from`/`to`/`type` as an operator edge | Every write |
| (d) | Drop a non-operator `unblocks` edge whose `from` or `to` is not a node | Every write |
| (d2) | Drop a non-operator `unblocks` edge between an epic and its own member (FR-30) | Every write |
| (e) | Drop a node's zone entry naming a zone missing from the catalog | Every write |
| — | Refuse a cycle in the enforced edges (throws `SequenceCycleError`, D-8) | Every write, after step (e) |
| (f) | Renumber ranks 1…N by sorted position | Every write |
| (g) | Rewrite the `dependsOn` mirror from the edges; set `version: 2` | Every write |

On the **operator-edit path** (`operatorEdit: true`, used by all three correction routes and the existing gate/planning routes), steps (a)/(b) are skipped — the submitted document already carries the operator's own intended state — but (c) through (g) still run. On the **sequencer path**, (a)/(b) run first whenever the prior file parsed (D-2: operator state always comes from the prior file, never from the submission, so a pass that started before an operator edit and finishes after never echoes the edit away).

## Version rules and the rollback hazard

- **NFR-1 (forward and backward read).** A version 1 file still reads: `parseSequenceJson()` upgrades it, turning each `dependsOn` pair without a matching `unblocks` edge into one (ai-inferred, confidence 0.7), and always returns `version: 2`. An older build (the frozen parser fixture, `src/lib/backlog/__tests__/fixtures/parse-sequence-v1.ts`) still reads a version 2 file — it simply doesn't know about `zones` or `dismissed` and ignores them.
- **D-4 (`informs` always dropped).** At any version, before edge validation. A document that still has one is never refused for it.
- **D-6 (`dependsOn` is derived, not input, on version 2).** A version 2 document's `dependsOn` field is validated for shape only, then ignored; the parser and the write door both set it from the enforced edges via `withDependsOnMirror()`, so every reader — a route, the side panel, the table — sees the same derived value.
- **Rollback hazard.** An older build can still *read* a version 2 file (NFR-1), but if it *rewrites* one — for example, a plain gate change — it drops the `zones` catalog and every node's `zones` entirely, and turns a `dismissed: true` operator edge back into a live operator edge (it has no `dismissed` field to preserve, so the edge round-trips without it). Deploy order matters: do not run an older build against a project whose sequence.md already has zones or a dismissed edge an operator cares about.

## Correction routes

All three are admin-only: none has a `route-scopes.ts` row, and unlisted means admin (D-12), so an agent token cannot correct the sequence. Each starts with `rejectUnsafeDashboardMutationRequest()` and runs through `correctSequence()`, which maps a `SequenceEditResult` or a thrown error to a response (`src/dashboard/server/routes/backlog.ts`). Operator edits serialize through one queue, `editSequence()`, so two edits in flight at once never race each other's read-modify-write (FR-32).

| Route | Body | Success | `invalid` | `not-found` | `conflict` | Cycle |
| --- | --- | --- | --- | --- | --- | --- |
| `POST /api/backlog/sequence/dependency` | `{ from, to, action: 'add' \| 'dismiss' \| 'remove' }` | 200 | 400 — `from === to`, or an epic/member pair | 404 — `from`/`to` not a node; no edge to dismiss; no *operator* edge to remove (hints to use `dismiss` instead) | — | 409, message plus "Dismiss one of these dependencies first." |
| `POST /api/backlog/sequence/zone-membership` | `{ issueId, zone, action: 'add' \| 'exclude' \| 'clear' }` | 200 | 400 — `issueId` is an epic ("set zones on its children") | 404 — unknown issue or zone; no operator entry to clear | — | — |
| `POST /api/backlog/sequence/zones` | `{ action: 'create' \| 'update' \| 'delete', id, title?, paths?, project? }` | 200 | 400 — non-kebab-case `id`, empty `title`/`paths` | 404 — `update`/`delete` on an unknown `id` | 409 — `create` on an existing `id` | — |

`applyDependencyEdit`, `applyZoneMembershipEdit` and `applyZoneCatalogEdit` (`src/lib/backlog/operator-edits.ts`) are pure: each mutates the given `SequenceDoc` in place and returns `{ ok: true }` or `{ ok: false, code, error }`. They never delete a non-operator edge or zone entry left behind by an edit — the write door's own canonicalize steps (c) and (e) clean those up on the next write.

## The result file

The sequencer writes its JSON to `sequenceResultPath(projectRoot)` (`src/lib/backlog/sequence-io.ts`): `.pan/backlog/sequence-result.json`, gitignored next to `manifest.json`. `pan backlog write-sequence <file>` deletes the file named by its argument — but only when it resolves to exactly that path, never any other argument — right after `writeSequenceMd()` returns and before the commit. On a validation error or a refused cycle the command returns before reaching that line, so the result file survives for the next pass to fix.

The commit and push happen only when `decideProjectArtifactCommit` (`src/lib/overdeck/project-artifact-policy.ts`, PAN-6945) allows it; otherwise the command prints `Backlog sequence saved in …; not committed: …` to stderr and `sequence.md` stays as the only record of the write.

**When both sides changed (PAN-4166).** The push replays the local commits onto the upstream tip. If one conflicts, `pushPlanArtifacts` combines both sides by content into one commit instead (`src/lib/overdeck/plan-files-combine.ts`):

- **`sequence.md`** (`sequence-combine.ts`): the ranking with the newer date wins as a whole. What the operator set is merged on its own against the common base: dependencies (added, dismissed or removed), zones, zone entries, `gate` and `planning`. The side that changed a value wins. If both sides changed it differently, or the dependencies of both form a circle, nothing is pushed and the message names it. If the newer ranking no longer has the issue, the setting is left out and a warning says so. If both rank an issue for the first time with a different `gate` or `planning`, the newer ranking counts, and a warning says so: the sequencer sets these values too.
- **An order book** is merged by entry against the common base. Entries that either side added stay, and a removal on one side counts. If two entries of a lane then have the same number, the lane is numbered again. If both sides changed the same entry or field differently, nothing is pushed and the message names it.
- **`index.json`** is built from the merged books and keeps the local queue order.
- If the local commits also change any other file, for example a spec, nothing is combined and nothing is pushed, also when that file does not conflict.

Local commits also reach upstream under another sha, for example when a branch that started from local `main` is squash-merged. Then git's merge base is too old, and an entry that was removed since would look like a new one. So each value is also compared with what the two sides had since the base (`decide`, `src/lib/overdeck/combine-values.ts`): if upstream has a value that the local side had and changed again, the local decision is the later one, and the other way round.

Before the push, the old local tip is kept under `refs/overdeck/plan-backup/<time>` (the newest 10 stay). To read one: `git show <ref>:.pan/backlog/sequence.md`. A verb combines at most 20 local commits, none older than a day. A larger drift is `held`: nothing is pushed or moved, the Activity feed says so once a day, and Needs you shows it until it is over (`docs/DASHBOARD-ARCHITECTURE.md`, "Plan homes that drift"). `pushPlanArtifacts(planHome, { byPerson: true })` combines it anyway; only code that acts for a person may pass that, and the **Repair now** button under Needs you does. Nothing is ever force-pushed.

If the combined push lands but local `main` cannot move onto it (an uncommitted change is in the way), `refs/overdeck/plan-combined/<branch>` remembers what was pushed. The next combine starts from there, so an entry removed since then stays removed.

**To repair a held drift:** press **Repair now** under Needs you. If it is not possible, the card says why and can hand it to a conversation. By hand: merge the upstream branch into the local one, combine the files by the rules above, and push. Compare the operator settings in the JSON block of both `sequence.md` versions, not only the ranking.

## Gate mapping

The sequence file keeps the legacy `NodeGate` spelling for backward compatibility; the pickup vocabulary is normalized on read (X-3):

| `sequence.md` `gate` | Pickup gate (`normalizeGate()`, `src/lib/backlog/pickup.ts`) |
| --- | --- |
| `auto` | `auto` |
| `ready` | `promote` |
| `blocked` | `vetoed` |

## Topic index

CLAUDE.md's Topic Index links here as "Backlog sequencing: schema, write door, dependencies and zones".
