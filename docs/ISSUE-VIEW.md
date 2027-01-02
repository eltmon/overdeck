# Issue View Kit

The issue view kit gives the dashboard one issue view in two shells, the issue drawer and the Command Deck's Stage issue tab, plus the compact project-tree rail row. Each shell owns routing and frame chrome only; the view itself, its shared issue data, status semantics, and operator actions belong in `src/dashboard/frontend/src/components/issue-view/` and `components/issue-detail/` rather than being reimplemented per shell (PAN-5246).

## Data model

`IssueViewModel` is a derived, read-only view model with `header`, `narrative`, `pipeline`, `agents`, `verification`, `ship`, `activity`, `resources`, and `operator` groups. `useIssueView` builds it by composing the existing review-status, cost, workspace, activity, and ship-log query hooks plus the dashboard store's agent selector. Tasks remain owned by the canonical `TasksPanel`, `TasksRail`, and `TasksTab` queries so the issue view does not fabricate a second task model. It must reuse those hooks and their query keys; it must not introduce another endpoint, polling loop, store, or direct canonical-state access, with one exception: the header title comes from `useIssueRecord` (list entry first, else `GET /api/issues/:id`), the one per-issue read the issue view adds (PAN-5171). That read adds no polling loop, store, or direct canonical-state access of its own. Writes continue through the domain's existing write door.

## Shared components

The kit currently owns these reusable pieces:

- `IssueView` is the semantic boundary used by all three shells. `IssueViewFullscreenButton` provides the shared promotion control.
- `AgentStepRow` renders work, review, test, and ship sessions with the same status, model, cost, verdict, and operator affordances.
- Registered workers (`pan worker run`, role `worker`, PAN-3920) appear in the issue's agent list and in the Command Deck issue tree and the conversation header's agent menu as `work`-type rows labeled **Worker &lt;n&gt;**, one per `agent-<issue>-worker-<n>` state directory. Their transcript resolves from the worker's own working directory (`.swarm/worker-<n>` or the workspace).
- `ActiveAgentPanel` renders selected-agent metadata plus resume and message actions; the rich transcript stays in the Session surface. The issue view no longer mounts it (PAN-6327 D-9).
- `IssueMessageDock` is the message box at the bottom of every tab that has no input of its own, and `SessionBox` in it uses the transcript's `ComposerFooter`, so one conversation never has two mounted composers (see [The message box](#the-message-box-pan-8026)). `TellComposer` is the message form of `ActiveAgentPanel`.
- `IssueTopBand` is the top of the drawer and of the full page: the sentence with the one button, and below them the question cards (see [The top band](#the-top-band-pan-8026)). `components/needsYou/QuestionCard.tsx` is the one card that answers a question, a plan, a permission, a sign-in or a Flywheel request; the band, the top bar and both Home modes render it, and its body, `DecisionAnswer`, is also on the Board.
- `IssueText` shows the issue's own text, folded above 480 px on the Overview. `WorkStory` tells what a session did in sentences: with a limit it is **Latest** on the Overview, without one it is **Short** on the Conversation tab. Both read `useSessionMessages`.
- `ShipProgress` renders compact and full merge/verification progress.
- `VerificationGates` renders the current verification cycle and gate results.
- `TasksPanel`, `TasksRail`, and `TasksTab` retain the canonical PAN-2696 task-status semantics. Collapsed rail rows use the shared `taskTotals` rollup and never poll task detail per issue. The Tasks tab chip, the drawer task list and the Happened feed all count a done task with `taskStatusBucket` (`completed` and `cancelled` both bucket as done), so their counts agree (PAN-5928).
- `TasksPanel`, `HappenedFeed` and `PlanMapViewer` read the plan through `usePlanQuery` (`components/xbrief/usePlanQuery.ts`). They share the cache entry `['plan', issueId]`, which holds `null` when the issue has no plan. A new reader of that key must use the hook (PAN-7243).
- `StartAgentCta` selects one start, clear-and-start, or resume mode. Its issue-view form includes model and harness overrides; the kanban chip and Fleet inline forms deliberately do not. In the drawer the issue-view form renders on the Conversation tab: as the no-agent start surface, and as the row under an ended agent's meta row.
- `IssuePipelineStrip` is the compact six-phase strip of the drawer. Selecting a phase opens that phase's agent conversation. It takes its right-hand controls (the checks chip) as children.
- `IssueChecksChip` shows the PR check state and opens the `VerificationGates` card in a popover.
- `IssueTitleRow` (`components/issue-view/IssueTitleRow.tsx`) is the one title row of both shells: the issue id, the title (an `h2` in the drawer, an `h1` in the Stage tab), the state badge, the cost, the action strip, and shell-specific `leading` and `trailing` slots. The Stage form wraps in a narrow pane; the drawer form never wraps.
- `IssueStateBadge` and `IssueCostChip` are the header facts: the state badge (the word of `issueStateWords`, in the tone of `resolveFeatureStateBadge`) and the spend on the issue so far.
- `resolveIssueTab` (`components/issue-detail/issueTabs.ts`) is the one table of tab values: every value either shell has ever accepted, mapped to an entry and a view.
- `IssueBrowserTabs` (`issue-view/IssueBrowserTabs.tsx`) stands under **Latest** on the Overview: the issue's open tabs in Overdeck's browser; an issue without any shows nothing (PAN-7797). A sign-in that an agent waits for is a card of the top band.
- `IssueChecksPanel` renders the PR's check runs.

`useIssueView`, `IssueViewModel`, the shared derivations, and the public components are exported through `components/issue-view/index.ts`.

A closed-out issue derives as `closed`, because the tracker outranks the PR in the derived-state precedence. `isShipped` treats `merged`, or `closed` with `pr.merged`, as shipped (PAN-5310); a closed issue whose PR is still open is not shipped, and its top says "Its pull request is still open". A shipped issue renders the Ship step and ship status as merged, shows "Merged and closed out", and raises no `stopped` needs-you item for its finished work agent. A `closed` issue without a PR was cancelled, so it stays unshipped. An issue older than the tracker's closed-issue poll window gets its derived state once it is backfilled, and its merged PR is read one branch at a time (`readMergedPullRequestForBranch`), because the repo's closed-PR listing reaches only about 100 rows. `pan show`'s CV outcome is unaffected by this change: `deriveCvOutcome` still treats `closed` with any PR as shipped, so a shipped issue's `in_progress` entry counts as a success there even when the issue view itself would not call it shipped. Nothing is written back to `cv.json` (PAN-3420).

An epic lands in slices. For an open issue labeled `epic`, `deriveState` never returns `merged` because a PR merged: the state falls through to `working` (live pane only), `parked`, `planned` or `backlog`, and the merged PR is reported as `mergedSlice: { number, url }` instead of `pr`, so the header badge, the Ship and Done steps, the checks chip, the status sentence and Close out all stay off. The squash-merged branch still looks ahead of main, so the branch count does not mean `working` for a merged-slice epic. Pipeline membership resolves such an epic to `planned_backlog`, never `post_merge_limbo`. The headline reads "One part is merged (#N)", and the activity feed reads "Slice #N merged to main — more slices to land" (PAN-5279).

The same holds for a ticket without the label that asked for its next part (`pan plan next-part`, PAN-8466). The only record is the journal entry `part.next-requested`; `derived-next-part.ts` reads it in both loaders while the merged PR is the one that the entry names and no `merge.completed` came after it. `mergedSlice` then has `nextPart: { part, mergedPart, phase }`, and `phase` is `planning` (a live pane of role `plan`), `building` (another live pane) or `waiting`. A failed start of that part shows as `workStart`, as for a first part.

The Stage tab's title row (`IssueTitleRow` with `wrap`) wraps the title to at most 3 lines (`line-clamp-3 break-words`). The drawer's fixed-height row keeps `truncate`. Both keep the full title in the heading's `title` attribute.

## Density model

`densitySections.ts` owns `DENSITY_SECTIONS`, the declarative membership map for `rail`, `cockpit`, and `console`. Density changes layout and section visibility; it does not create three component trees or three versions of status logic. A shell wraps its existing routing and interaction glue around `<IssueView density="…">`.

`IssueDetail` has three densities. `drawer` and `page` are the same composition (pipeline strip, top band, tab strip, full-width tab body, message box) in the two shells: the drawer passes `drawer`, the Stage tab passes `page`. `rail` is the compact anatomy (phase rail, active conversation, one action strip). `DENSITY_SECTIONS` keeps both name lists, `console` for the drawer and `cockpit` for the Stage tab; an element the two shells share carries both names on nested wrappers.

### Project-tree rail row

The Issues list of the left column (`src/dashboard/frontend/src/components/CommandDeck/ProjectTree/`) renders one collapsed/expandable row per issue (`FeatureItem`). `ProjectNode` lists the open issues first and folds the merged ones with nothing left to do into one line (PAN-7480).

Every row shows one dot, the title and the spend, then the issue ID, the state in words and two times (`IssueStateLine`). The dot (`IssueRowDot`) is amber when a person is needed, blue while an agent works, green when the issue is merged with nothing to do, else a hollow ring. It reads `lib/issueListFacts.ts`, the same facts as the tab and the filters.

A row keeps its own height while data is read (PAN-8276), so that the rows below it do not move under the pointer. Data is read until the agents, the conversations and the states of the issue are there. `IssueStateLine` takes this as `reading` (the left list, Work and Board; the phone passes nothing), and `useKeptLines` keeps the number of lines the line was first shown with. A line of one line stays one line: words that come later are cut, never a time, and the hover text and the card have all of them. If the ID and the words would get less than 96 px, as in a list 200 px wide, the times still go to the next line. The hold ends when the words change after everything was read, for example from "In review" to "Changes requested", or when the width changes by more than 20 px. From then on the line may take two lines. A line that is first shown when all is known has no hold. The height that a line of two lines keeps is measured again when a web font arrives (PAN-8355), because the substitute font gave it another height; the line keeps its two lines. The spend has `line-height: 1`, so a title line with it is as high as one without. On the Board, the cards of the strip above the columns cut their words to one line and always have two lines for their sentence, so the columns below keep their place too.

An unfolded row has only the issue's agents and conversations, and **Full page** (PAN-8031). `ExpandableSessionNode` renders each agent, `ReviewGroup` puts the reviewers under their review, and the conversations follow with the one that builds the issue. An issue without any says "No agents or conversations yet."

`UnfoldedPart` draws what stands under the row, and keeps its room while the agents and the conversations are read (PAN-8276). It is as high as it was when this browser last showed it, and at least one line: invisible rows of the real classes stand in the same grid cell. This browser remembers the number of agent rows and conversation rows, and the height and width of the rows, in `localStorage['mc-feature-room:<issueId>']`, for example `3,1,188.2,199`. The height counts where the list is within 20 px of that width, because a narrow list wraps an agent's words; to learn it on a first visit, the rows behind the one line are drawn once, unseen. What is known shows at once, so agents do not wait for the conversations; while nothing is known the part says "Reading agents and conversations", and "No agents or conversations yet." waits for both answers. What needs more room than there is, on a first visit or when the issue has more agents since, comes as one line such as "4 agents and 1 conversation", with the arrow of the agent rows in front of it; a press on it shows them all, and a press with the keyboard puts the focus on the first row. These texts stay on one line in every width. The room is kept until the row is folded or that line is pressed. An agent that starts later is added as before.

The row has no button that starts, merges or cleans up something, and it reads nothing for itself. The right-click menus of the row and of its agents stay. Everything else that the row had is in the issue:

| The row had | Where it is now |
| --- | --- |
| Start, Resume, Merge | the top band; Resume also in Actions |
| the app link, "start app", the stack with its menu, the container names | Overview › Test stack (`UatEnvironmentPanel`) |
| CPU and memory of the containers | the Resources page |
| "Cleanup" | Actions › Delete workspace |
| the state note and badge, the five steps | the header, the steps under the title |
| the ship line, the drift of Deft | Overview › Ship |
| the pull request, the merge batch | Changes |
| folder, branch, plan, PRD, tasks | Overview › Workspace, Changes, Plan, Tasks |

`inventory.ts` names the new home of each section of the `rail` view.

**The state note and badge of the issue's header.** `issueStateNote()` (`lib/issueStateWords.ts`) names one fact that the word does not say: `Work agent not started`, `Work start held`, `Work start retrying`, or `Unmerged commits` for a branch ahead of main with no agent. The word stays the state. An issue whose standing names a conversation, a planner or a stall has no note. The text of the badge is the word; `resolveFeatureStateBadge()` (`ProjectTree/featureStateBadge.ts`) gives only its tone:

| State | Tone | Token |
| --- | --- | --- |
| `backlog`, `parked`, `planned`, `closed` | rest | `--muted-foreground` |
| `working`, or a conversation builds it | machine | `--info` |
| its conversation waits, or it is stalled | rest | `--muted-foreground` |
| a planner works on it | specialist | `--signal-review` |
| `in-review`, `changes-requested`, `ready`, "Needs you", a push that waits for the operator, a review that never started | human | `--warning` |
| `merged` | outcome | `--success` |

### The words and the times (PAN-7616, PAN-8028)

**One table has the words.** Every list and view says what an issue waits for with `issueStateWords` (`lib/issueStateWords.ts`). The fixed words are `ISSUE_WORDS` in `packages/contracts/src/issue-words.ts`, because the server names the tickets of an epic with them too. The answer has three parts: `text`, the word for rows and badges, and `headline` and `sentence` for the top of the issue and its hover card. The first line that fits wins:

| Word | Headline | Sentence |
| --- | --- | --- |
| Closed | Closed, or "Its pull request is still open" | This issue is closed. Nothing needs you. With an open pull request: Close the pull request, or merge it if you still want the change. |
| Merged, and what happens next (`mergedWords`) | Merged | when the issue closes, or the status of the ticket |
| Needs you | The agent has a question. For a refused merge: The merge needs you | Work waits until you answer. For a refused merge: the reason |
| Ready, waiting for your push; Pushed, waiting for the pull request; Finished, nothing to push | the word | what to do |
| Approved, waits for the merge | Ready to merge | The review is done and all checks passed. |
| Built in a conversation | A conversation builds it | The review starts after the conversation asks for it. |
| Review never started | Nobody has reviewed this | There is a pull request, but no review ever ran. |
| Changes requested | The review found problems | They get repaired, then the review runs again. |
| Approved, N tests left; Approved, waits for its tests | Approved, the last tests run | It can merge when they pass. |
| Approved, a test failed; In review, a test failed | the word | It has to be repaired before it can merge. |
| Approved, conflicts with main | the word | It can merge after the conflict is gone. |
| In review; In review again | A reviewer reads the change | Nothing needs you. |
| Draft pull request | the word | The review starts when it is no draft any more. |
| Building: &lt;conversation&gt; | A conversation builds it | the tasks that are done, or Nothing needs you. |
| Waiting: &lt;conversation&gt;; Stalled: no agent since &lt;date&gt; | Nobody works on it now | why the conversation waits, or since when nobody works |
| Planning | An agent plans it | The plan comes before any code. Nothing needs you. |
| Building | An agent writes the code. Without one: The work has stopped | N of M tasks are done. Without an agent: It was started, but no agent works on it now. |
| Planned, not started | the word | The plan is ready. No agent works on it. When the ticket is in progress or in review: Linear says it is in progress. |
| Parked | the word | Nothing starts it until you unpark it. |
| In progress in &lt;tracker&gt;; In review in &lt;tracker&gt; | the word | No Overdeck agent works on it. Ask who does before you start one. |
| Not started | the word | It has no plan yet. An agent plans it first. |

- An agent that is stuck, cannot reach its model or did not start changes the headline and the sentence. The word stays the state. A list has no headline, so Home and Backlog say the reason after the word (`agentStoppedReason`): "Building: the agent got stuck", "Building: the agent cannot go on".
- An open epic with a merged part has the headline "One part is merged (#N)".
- A ticket that goes on with its next part has the headline "Part 1 is merged. Part 2 is being planned", "is being built" or "waits for its agent" (`partPlanning`, `partBuilding`, `partWaiting`), and the word **Planning** while the planner runs. A question, a failed start and a parked issue say more and win (PAN-8466).
- "Needs you" comes from `derived.attention`, and no surface sets it. A merged or closed issue keeps its own words. The hover text of "Needs you" is the state.
- A group name (a lane, a column, a tab, a chip) is no state of an issue and has its own name. A reason ("not released", "waits for PAN-12") stands after the word.
- An issue in the state `backlog`, or of which Overdeck knows no state, reads what its ticket says when that is in progress or in review: "In progress in Linear" (PAN-8035). Somebody works on it without Overdeck. Every other such issue reads "Not started". `progressElsewhere` (`lib/trackerState.ts`) decides it, for the word and for the order in Work.

**`standing` is required.** It names who builds the issue ("Building: Fix login") or since when nobody does, so a list that forgets it does not compile. A list calls `useWordsOf()` or `useStandingOf()` (`components/issue-times/useWordsOf.ts`) once and hands the answer to its rows. A view of one issue calls `useIssueTimes(id, useIssueStanding(id))`. The phone passes `null`. `agentLive` is for a surface that knows its agents itself; it never changes the word. A planned issue that nobody started is never Stalled, however old it is (PAN-8011). `issueStanding` (`CommandDeck/pipeline-helpers.ts`) decides the standing (PAN-7562, PAN-7582): it replaces the words before the review, never those of an issue in review, ready, merged or closed. The badge cuts the conversation's name at 28 characters and links to it.

**The guard.** `npm run lint:state-words` (`scripts/lint-state-words.mjs`, a step of `npm run lint`) fails on a state word that is written outside the table and on a text that a state name chooses. `scripts/state-words-baseline.txt` lists what may stay, such as group names and the steps of a pull request. It only shrinks. `components/issue-times/sameWords.test.tsx` shows one issue per state on every surface and expects the word of the table; `tests/pan-8028-same-words.spec.ts` does it in a browser.

**The times.** How long an issue waits comes from `lib/issueTimes.ts`. `useIssueTimes(issueId, standing, record?, listedState?, opened?)` (`components/issue-times/useIssueTimes.ts`) joins words and times with the minute clock, so a tick renders the line and not the list.

| Component (`components/issue-times/`) | Shows | Used by |
| --- | --- | --- |
| `IssueStateLine` | the words, the time in the state, the time open. When they do not fit on one line, the times go to the next one. Words that need more than a whole line are cut, a time never is. The model and the task progress get only the room that the whole state leaves, and are left out with their dot when less than a readable part fits | left list, Work, Board, phone list |
| `IssueCellTimes` | the same two times as cells of a table | Home, Backlog |
| `StateTimeText` | the time in the state, in the strong weight (`--thread-strong-weight`) and `text-foreground` when it is more than twice the usual | all of them, the header badge |
| `IssueTimes` (`IssueTimesBar`, `IssueTimesTable`) | the bar, the sentence on the longest step and, with `table`, the table | hover card (no table), Overview, phone sheet |

The bar has three tones: work (planned, built, reviewed), wait, and the present step, which is `--activity` while an agent works on the issue. `record` is the issue as its own read gave it, for an issue that the dashboard's list does not hold.

**A time that nobody knows (PAN-7647).** A row leaves the time out: `Planned, not started · open 264d 5h`. The dot stands before the open time only when no time in the state does. It never begins a wrapped line, nor does the one before the model (`.clip` in `issueTimes.module.css`). The hover card and the issue page name it: `IssueTimes` says `not known` once and that Overdeck did not record when the present step began. The open time of a row comes from the store's issue, else from `record`, else from `opened`, which is the row of the list itself: `/api/issues/resource-allocated` sends `createdAt` for the left list and Home, so both have the open time without a live connection. While nothing has read the issue, a card leaves the open time out (`hasRecord`); an issue without a date reads `Open: not known.`

**The time belongs to the words (PAN-7647).** `issueStateWords` also returns `since` when its words do not hold from the begin of the present step: a waiting conversation's last turn (`IssueBuilder.sinceMs`), a stalled issue's last activity, or `null` when nobody knows (`standingSince`). Home's rows carry the same as `RowStatus.since`, there also for a parent that is ready to close (`epic.lastChildClosedAt`). `stateTime` and `issueMoments` both take `since`, so "Longest in this state" follows the times that the rows show. The left list decides its standing with `listRowStanding` for the row and for its order.

### Work: one selection, two layouts (PAN-8035)

Board (`/work/board`) and List (`/work/list`) are two layouts of one page. `WorkIssues` (`components/work/WorkIssues.tsx`) stays mounted while the layout changes. It calls `selectWorkIssues` (`lib/work/workIssues.ts`) once and hands the groups to `KanbanBoard` or `PipelineView`, which pick no issue themselves. So a filter shows the same issues in both, and a new filter goes into `selectWorkIssues`, never into a layout.

**The group of an issue.** The derived state decides, like the word on each row. Where Overdeck knows nothing of the issue, the tracker decides only whether it is done or canceled. An issue that only its ticket calls in progress or in review stands under Planned or Not started, because no agent of Overdeck builds or reviews it. Its row says "In progress in Linear", and with the sort **Priority** it comes first in its group. The first line that fits wins:

| Fact | Group |
| --- | --- |
| canceled in the tracker | none; only **Canceled** shows it |
| membership `post_merge_limbo`; derived `merged` or `closed` | Done |
| derived `ready`, `in-review`, `changes-requested` | Review and merge |
| derived `working`, and the only live agents of the issue have the role `plan` | Planned |
| derived `working` | Building |
| derived `planned` | Planned |
| derived `parked` | Not started |
| derived `backlog` or none, and tracker done or the label `merged` | Done |
| derived `backlog` or none, `hasPlan` | Planned |
| everything else | Not started |

An issue with the label `closed-out` shows only with **Include closed-out**. Done shows 12 issues and **Show all**; merged issues that still wait for their close-out come first and are never cut off. The Board has the groups in the order of the work; the List starts with Building and Review and merge (`listOrder`). The phone keeps `groupPipelineIssues`.

**The address has every filter** (`lib/work/workFilters.ts`), so a change of the layout, a reload and Back keep them. An unknown value counts as absent, so it never hides work.

| Parameter | Values | Control |
| --- | --- | --- |
| `show` | none, `flywheel`, `canceled` | **Show**: Current, Flywheel, Canceled |
| `phase` | `not-started`, `planned`, `building`, `review`, `done` | the group buttons with their counts |
| `blocked`, `noPr`, `ready` | `1` | **Blocked**, **Not ready to merge**, **Ready to start** |
| `closedOut` | `1` | **Include closed-out** |
| `done` | `all` | **Show all** under Done |
| `sort` | `state`, `open`, `newest` | **Sort** |
| `group` | `project`, `label` | **Group**, in the List only: it changes the order of the rows, never which issues show |

Old values of `phase` still work: `ship` gives `review`, `work` gives `building`, `plan` gives `planned`, `ready` gives `not-started` with `ready`. The next change of a filter writes the new form.

**Canceled** asks the server (`GET /api/issues?cycle=canceled&includeCompleted=true`), because the store has no canceled issues. **Flywheel** shows the seven steps of `GET /api/flywheel/status` (`components/work/FlywheelSteps.tsx`), not issues of the store: a card can name an issue that the store does not have, and Deploy and Done today are merges. Only project and search apply to it; the other controls are hidden and keep their values. The status covers one project, so a filter for another project says so and shows no card. Every read of the page that failed is asked again after 30 seconds (`lib/readAgain.ts`), never because a layout mounts.

Tests: `lib/work/workIssues.test.ts` (a case for each line of the table), `components/work/WorkIssues.test.tsx` (the same issues in both layouts for each filter) and the browser check `tests/pan-8035-work-layouts.spec.ts`.

### Work, Merge (PAN-8036)

Merge (`/work/merge`, Tab id `awaiting-merge`) is the third view of Work. It shows everything about merging in one place. `WorkMerge` (`components/work/merge/WorkMerge.tsx`) has these parts, in this order:

| Part | Component | Which issues |
| --- | --- | --- |
| Ready to merge | `ReadyRow` | derived `ready` |
| Merge train | `MergeTrainSection` | the board of the train, per project; see [MERGE-TRAIN.md](MERGE-TRAIN.md) |
| Blocked | `BlockedRow` | failed checks or a merge conflict |
| Merge policy | `MergePolicySection` | every issue in flight, with Auto or Hold |
| Not ready, merge anyway | `ForceRow` | an open pull request that is not ready; folded |

`MergeRow` is the shared frame of the three rows; `buttons.ts` has their buttons. For a project with acceptance checks it also has the collapsed summary of the results (PAN-8037, `useAcceptanceRows`). The project of Work narrows all parts. The search narrows all but the merge train, which says so. `/awaiting-merge` leads here (`LEGACY_WORK_PATHS`).

**Force.** `lib/issueForce.ts` holds both questions, **Force approve** and **Force merge**, for the row and for the menus. Each asks to type its name first, like **Reset to Todo** and **Cancel issue**. In the menus of an issue with an open pull request that is not ready to merge, `ForceItems` puts them at the end of **Danger**. They are no entries of the action registry.

**When it merges.** The Overview of an issue in flight has the same Auto and Hold (`issue-detail/WhenItMerges.tsx`), above **Workspace**. An open issue has it before there is a pull request too: `GET /api/merge-train/auto-merge` reports every open issue the dashboard shows, except one that stays on this computer. When Overdeck holds no tracker row of the issue, the rule is unknown and no button is pressed; a press on a button that is not pressed always writes its rule, never `default`.

Tests: `components/work/merge/*.test.tsx` and the browser check `tests/pan-8036-work-merge.spec.ts`.

### What a session row says

An agent's row under an issue has two lines: the name, marks and cost, then what the session does now, when it was last heard and its model. The words come from one function, `sessionActivityWords` (`lib/sessionActivityWords.ts`, PAN-7454). `AgentStepRow` (left column and cockpit) and `IssueSessionList` (the Conversation tab) both call it, so they always agree. The first match wins:

| The row says | It means |
| --- | --- |
| ended | the session is over and nothing more is known |
| ended unexpectedly | it stopped without finishing; in red, like a connection that Overdeck gave up |
| ended · plan finalized (or another outcome) | it is over, and this is how it ended |
| Connection to Claude broke, goes on by itself | its last turn ended because the connection broke; the words name a pause, a missing network or that Overdeck gave up ([PIPELINE-GATES.md](PIPELINE-GATES.md#a-broken-connection-to-claude-pan-7651)) |
| waiting for you | it asked a question or needs a permission |
| paused | it is suspended and can be resumed |
| working | it runs a tool or waits for its model |
| waiting for its tests | a Review, reviewer or Test finished its turn while a command it started still runs |
| waiting for a command it started | the same for any other agent |
| approved / changes requested | an idle Review whose pull request has this verdict |
| idle | it is open and does nothing |

The server counts the running commands from the transcript (`runningBackgroundTaskCount`), only for an idle live agent whose harness records them. In `IssueSessionList`, a row the activity route does not know keeps "open" or "ended". The status in the header of the open session (`DrawerAgentSession`) uses the same words, also when an agent is shown through its conversation row.

### Header title

The drawer and Stage tab headers render through `IssueTitleRow`, and with the phone sheet header through `IssueHeaderTitle`, backed by `useIssueRecord`: the list entry wins when the store already has it; the per-issue read (`GET /api/issues/:id`) covers issues the list lacks — the snapshot still loading, a new issue, a backlog or canceled issue, or an issue aged out of the tracker sync window. While the read is pending the header shows a skeleton bar; on failure it shows the issue id with "title unavailable" or "not found on tracker". It never shows a placeholder string (PAN-5171). In the drawer, "not found on tracker" waits for the project list (`recordStatusBeside`): until then a 404 shows the skeleton, and "title unavailable" when the list could not be read (PAN-8168).

### One view, two shells (PAN-5246)

The drawer and the Stage issue tab render one issue view: `IssueTitleRow` and then `IssueDetail`. Each shell owns routing and frame chrome only. A shell decides where the view mounts, how its tab value is stored, and what sits around the title row; it renders no section of its own.

| | Drawer | Stage issue tab |
| --- | --- | --- |
| Frame | `IssueDrawer`: scrim and a 980px slide-over | `Stage/cockpit/IssueMissionControl.tsx`: the Command Deck centre pane, route `/command-deck/:project/:issue` |
| `IssueDetail` density | `drawer` | `page` |
| Header | the same three-row header (PAN-6327); the title is an `h2`; trailing: an icon-only tracker link (`Open <ID> on its tracker`) and the close button, which has a second one while it is scrolled out of sight, at the top of the drawer or at the end of the row of tabs (PAN-8234, PAN-8265) | the same three-row header; the title is an `h1`; leading: the `project / Issues /` breadcrumb (from a 900px container); trailing: the tracker link with the word **Tracker** |
| Tab state | the dashboard store and the URL (`?issue=…`, plus `&tab=…` once a tab is named) | frame state; read from `?tab=` through `resolveIssueTab` and written back on every tab click (`history.replaceState`) |
| Overview footer | none | the launch composition |
| Opens with | a click on an issue anywhere | **Full page** in the drawer or the left column, and the address `/issues/<ID>` on a desktop |

**The header has three rows (PAN-6327 D-1).** `IssueTitleRow` is a container-query root. Row A, the meta row (`data-row="meta"`), holds the breadcrumb (Stage only), the issue id, the derived state badge, a spacer, the cost, the **Actions** menu, the tracker link and the close button (drawer only); no label in it wraps. Row B is the title alone, clamped at two lines in both shells, with the full title in its `title` attribute. Row C is the pipeline strip in `IssueDetail`: the steps, then the chips.

**What each address opens (PAN-8029).** A ticket workspace has no page of its own; the issue is the page.

| Address | Opens |
| --- | --- |
| `/workspace/ticket:<KEY>` | `/issues/<KEY>?tab=gather`. `normalizeCurrentRoute` (`App/routes.ts`) rewrites it before the first render |
| `/workspace/<id>` of an issue's workspace | `/issues/<ID>?tab=repositories`. `WorkspaceRoute` replaces the entry once the registry has named the issue |
| `/workspace/<id>?view=tools` of an issue's workspace | `/issues/<ID>?tab=folder`, in the same way (PAN-8030) |
| `/workspace/<id>` of any other workspace | the workspace view |
| `/issues/<ID>` | the full page at `/command-deck/<project>/<ID>` (PAN-8033); on a phone the issue sheet, `/m/pipeline`. Without a project: the drawer over the page that was open last. Until the project is known: see below the table (PAN-8168) |
| `/issues/<ID>?tab=repositories`, `?tab=gather` or `?tab=folder` | the full page at `/command-deck/<project>/<ID>?tab=…`. Without a known project: the drawer over the page that was open last, which is All workspaces after a `/workspace/…` address |

**While the project list is not read (PAN-8168).** The address needs the project of the issue. `useIssueProject(issueId)` (`components/issue-view/useIssueProject.ts`) says what is known about it, and the address, the drawer and the top band read it:

| State | Means | The address | The drawer |
| --- | --- | --- | --- |
| `known` | the issue has a project | opens the full page | has **Full page** |
| `none` | the list is read, and the issue belongs to no project | opens the drawer | says "`<ID>` belongs to no project in Overdeck." |
| `reading` | the project list, or the homes of a shared prefix, is not read yet | shows "Opening `<ID>`…" in the place of the page; after 5 seconds (`OPENING_LIMIT_MS`) it opens the drawer | has no **Full page** yet, and says nothing about it |
| `failed` | an attempt to read one of the two failed. It lasts until data arrives, also through a new read | the same as `reading`, because a retry often works | says that the list could not be read, with **Try again** |

`App/IssueAddressRoute.tsx` stands around the routed page. While the line shows, the page that was open last is not mounted, because it would take the focus and send its requests. The line is a `role="status"` region and takes the focus, so a screen reader reads it on a page load too. A drawer that opened after 5 seconds stays when the list arrives. A person who goes to another page during the wait stays there. While the code of the drawer loads, the same line stands in its place (`IssueDrawerOpening`).

Do not read `isError` of the list for this. It comes only after the last retry, about 31 seconds, and goes away at the next read; use `readFailed` (`lib/readAgain.ts`).

All these rewrites replace the history entry, so Back does not return to the old address. Do not make new links to an old address.

**Four parts, the same in both shells (PAN-8026).** 1. The header and the row of steps. 2. The top band: one plain sentence with the one button that comes next, and below them the cards of what waits. 3. The tabs and the body of the tab. 4. The message box. `IssueDetail` renders parts 2 to 4 for `drawer` and `page`, so the two sizes cannot differ. The one exception is the tab **Folder**, which only the full page has (see [Folder tab](#folder-tab)). `issue-view/sameTop.test.tsx` compares them for every state, and `tests/pan-8026-issue-top.spec.ts` does it in a browser at 1440 and 390 px.

**One scroller for the whole issue (PAN-8083, PAN-8265).** Below 640 px only the shell scrolls, the drawer or the full page, with and without a question. From 640 px on it does so while a waiting card leaves the tab less than 360 px. The body of the tab is as high as its content, so every tab is read in the same way. The row of tabs stays at the top of the shell, and the message box stays at its bottom, inside the window, because the tabs above it can be long. The card of a question has no scroller of its own there, so the wheel and a finger do not stop inside it. Inner boxes that have a limit keep it: the transcript, the list of sessions, the diff, the plan map and the terminal. What `scrollIntoView` or the keyboard focus brings into view stays clear of the row and the box, by a scroll margin on the top band and the body (`issue-detail/clearOfSticky.ts`); a scroll padding on the shell would also cover the box, and typing there would scroll the issue. With enough room from 640 px on nothing of this applies: the body of the tab is the scroller, and the card has at most half of the window. `tests/pan-8083-narrow-issue.spec.ts` reads every tab to its last line in a browser.

**When a wide window scrolls as a whole (PAN-8265).** `followQuestionRoom` (`issue-detail/followQuestionRoom.ts`) measures while a card waits, on every tab. When the tab would get less than 360 px, it sets the attribute `data-whole-scroll` on the shell, so a low window counts too. The Tailwind variant `whole-scroll:` (`tailwind.config.js`) is true below 640 px or inside a shell with that attribute; every class of this layout uses it, so there is one layout and not a copy for wide windows. `max-sm:` stays for what is about width or touch.

- **It does not jump.** What counts is the room that the layout without the attribute gives, also while the attribute is there: the card at most half of the window high, and the row of tabs without the places at its end.
- **No other layout shows for a moment.** The code sets the attribute itself, before the browser paints, and React does not render the issue again for it.
- **The issue starts at its top.** When the attribute goes from 640 px on, the shell goes to its top first. The box of the full page keeps its old scroll position while it does not scroll, and the next question would open in the middle.
- **Order of classes:** `sm:hidden` wins over `whole-scroll:`. A part that shows only in this layout is `hidden whole-scroll:flex`.

`tests/pan-8265-long-question.spec.ts` compares the transcript and the terminal with and without a long question from 700 to 1440 px.

**A press on a tab shows its start (PAN-8083).** While the whole issue scrolls, a press that opens a tab, or a view inside a tab, can leave the start of the new content above the row of tabs, or less than 200 px of it in sight. Then `showTabStart` (`issue-detail/showTabStart.ts`) scrolls it to the row. A tab that is still loading can be too short to reach the row; it follows the tab while it grows, until it is there, the person touches the page, or 5 s pass. The shell has no scroll anchoring there, or the browser holds on to something below a loading tab and drags the view to the end; so content that arrives never changes the scroll position. Every such press in `IssueDetail` goes through `selectTab`: the tabs, the views, **Why it waits**, the steps and **Gather PRs**. Nothing else moves the page: not the opening of the issue, a tab that the state chooses, or a question that arrives.

**The ✕ stays in reach (PAN-8234, PAN-8265).** While the whole issue scrolls, the header of the drawer scrolls away with its ✕. While no part of that ✕ is in sight, a second one stands in its place (`drawer/RowCloseButton.tsx`). It has the same name, `Close issue drawer`, and does the same. Two hooks decide where, from what is in sight:

- **At the end of the row of tabs** while its place there is in sight (`issue-detail/usePlaceInSight.ts`). It is 44 px wide and 44 px high, or 34 px high from 640 px on. What the message box covers does not count as in sight.
- **At the top right of the drawer** otherwise, 44 x 44 px, because a long card can be higher than the window: then the header is above it and the row still below. It stands in `[data-close-slot]`, a sticky box without height at the start of the drawer. A fixed button would not do: the wheel over it does not scroll the drawer.

While it is not needed it is not on the page, so there are never two buttons with that name in sight, and at each point of the scroll there is one. Its place in the last line of the row is kept free for as long as the whole issue scrolls, or the tabs and the content would jump when it appears. The ✕ and **Question** stand on the line of the names of the tabs: in a narrow window the place to touch is 44 px high and a tab 34 px, and a padding at the top takes the words down. `IssueDetail` takes such controls as `rowEnd`. They stand beside the `tablist`, which may hold only tabs. The full page has no ✕.

**The transcript beside a question (PAN-8234).** A pane of 400 px leaves only about 110 px for the transcript, after the agent's header, the facts and the input, and the question card above takes none of that room back. So while a card waits and the whole issue scrolls, the body of the Conversation tab (all three views) is at least as high as the shell without the row of tabs and the message box (`issue-detail/followTabRoom.ts` sets `--tab-room`), and the pane in it is at least 540 px, for short windows and long lists of sessions. At the end of the scroll the card is then above the window. **Question** at the end of the row of tabs (`issue-detail/QuestionButton.tsx`) shows while the card is out of sight above, on every tab and in both shells. A press scrolls back to the card and puts the focus on it, never on an answer. Folding the card to one line was measured too: it saves a scroll but gives the transcript no height. Without a waiting card the pane stays at 400 px, so the input of the conversation is in the window when the issue opens.

The header has no next step of its own: the band has it. The **Actions** menu lists every action, also those that were an outlined second button before.

### A click on an issue (PAN-8027)

Every click on an issue opens the drawer over the current page. No view does it on its own; all use one door, `openIssueFromClick(issueId, { tab, agentId, trackerUrl })` in `lib/openIssue.ts`:

| Use | For |
| --- | --- |
| `IssueOpener` (`components/issue-link/`) | an ID or a title as a link, with the hover card |
| `IssueNameLink` (same file) | the same link in a row that has the hover card itself |
| `IssueAnchor` (same folder) | the link below both, without a class: a whole row as one link, or a text with its own style |
| `navigateToIssue` (`AgentPillPopoverRow.tsx`) | the click of a row beside its links; wrap the row in `IssuePeek` |
| `openPath`, `navigateToDecisionSubject` | a path that can name an issue; both ask `openIssueAddress(path)` first |
| `IssueNumberLink` (`chat/TranscriptIssueLink.tsx`) | an issue number in a conversation |
| `TrackerIssueLink` (same folder) | a link whose address is the page of an issue on GitHub, Linear or Jira: every Markdown text, the Needs you cards, the Plan tab, bot reports and WebFetch rows (PAN-8088) |
| `TrackerButton` (`components/issue-link/`) | the separate button for the tracker |

**The number and the title are links (PAN-8072).** `IssueAnchor` renders `<a href="/issues/<ID>">`. A plain click opens the drawer or runs `onOpen`. Every other click belongs to the browser: Command, Ctrl or middle click opens the address in a new tab, Shift click in a new window. No click reaches the row around the link, and Space works as it does on a button.

- **What is a link:** the number or the title of an issue whose plain click opens the issue, and the chip of a merge batch. Where a click goes to a conversation, a dialog or an epic page, the element is no link to the issue, because the address would say something else than the click does. Action buttons, the orbs of God View and options to choose from are no links either.
- **Two shapes of row:** a row without other controls is one whole-row link. A row with buttons inside keeps its own click, and its number and its title are two links. Never put a link in a button, or a button or a second link in a link.
- **Right click:** the number gives the menu of the browser (`keepBrowserMenu`), and the title gives the menu of the row where there is one. In a whole-row link the number is a `<span>` that stops the event.
- **Tab stops:** in a row that takes the focus itself, both links have `tabIndex={-1}`.
- **Two traps:** `cn()` joins classes and does not merge them, so `IssueAnchor` sets none, and a `block` link fills its line unless it has `w-fit`. And dnd-kit stops the click after a drag before React sees it, so a dragged card has `pointer-events-none`; else the browser would load the address of the link under the pointer.
- **Pane windows:** `paneWindows/pathForwarder.ts` forwards the clicks on links to the main window, and leaves out a link with `data-issue-link`, which forwards its own.

**The issue that is on the screen (PAN-8072).** A link in a text (`IssueNumberLink`, `TrackerIssueLink`) to the issue that already shows opens its tracker page, because the drawer has nothing new to show. `isIssueOnScreen` (`lib/issueOnScreen.ts`) decides: with an open drawer the issue in it counts and not the page behind it, else the full page. A link that names a tab or an agent still goes there, and a number whose tracker address is unknown opens the drawer. The rows of a list always open the drawer.

**A link to the tracker page of an issue (PAN-8088).** `TrackerIssueLink` opens the drawer when the address is an issue of an own project: `issueOfTrackerUrl` (`lib/issueHomes.ts`) decides from the cached registry and the issue homes, so the click waits for no request. Command, Ctrl or middle click opens the address, and so does a link to a foreign repository, another Jira site or a pull request. These also open the tracker, on purpose:

- **The address of a comment** (`#issuecomment-…` on GitHub, any `#…` on Linear and Jira, `?focusedCommentId=` on Jira), because the drawer cannot show the comment.
- **A link in a dialog** (`Modal`) or in the plan that covers the window, because both cover the drawer. They provide `IssueDrawerAvailableContext` as `false`.
- **A button or link that names the tracker** (`TrackerButton`, the arrow beside a comment, "Open github.com"): it is the one step to the tracker.
- **A link to the issue that is on the screen**, see above.

**The host.** Only the main layout mounts `<IssueDrawer />`, and it says so with `registerDrawerHost()`. There the door calls the store's `openIssue` and sends no `popstate`, so the page behind does not mount again. A window without a host (the phone pages, a pop-out, a pane window) goes to `/issues/<ID>`; a pane window forwards that path to the main window. A unit test of a click registers a host first, or it sees the address.

**The history entry.** `lib/drawerHistory.ts` writes the address. Opening adds one entry with `?issue=`; another issue or tab in the open drawer replaces it; closing replaces it too and never calls `history.back()`. So Back closes the drawer, Forward opens it again, and one Back after Escape can show no change. The next open reuses that closed entry. A write keeps the rest of `history.state`, and the path of a deck entry follows it, or the deck would lose its pane.

**"Full page"** (`useOpenFullPage`) first closes the drawer and then calls `openInDeck`, because the deck notes the current address on the entry that it leaves. It is absent without a project. After the deck has the new address, it sends `overdeck:issue-address` (`ISSUE_ADDRESS_EVENT`): a full page that is already open (`IssueMissionControl`) reads its tab again from the address on that event and on `popstate` (PAN-8030).

**Search.** Ctrl+K and / share a list that includes closed issues. In Issues, select Closed to
narrow the list. Clicking the title or pressing Enter on the selected result opens the drawer
over the current page. Tab to the tracker link and press Enter to open a separate tab. The search dialog disables
drawer interception of links so even a registered project's tracker URL opens externally.

**The folder of an issue.** Every way to the tab Folder uses `useOpenIssueFolder(issueId)` (`components/issue-link/`): **Folder** on Overview, the small button **Open the folder of &lt;ID&gt;** on a Workspaces row, and **Run workspace command** in the command palette. It closes the drawer and opens the full page on the tab. For an issue without a project it opens the drawer on the tab. While the project is not known (the project list is not read yet, or a read of it failed), it closes the drawer and goes to the address of the issue, `/issues/<ID>?tab=folder` (PAN-8079). `IssueAddressRoute` then shows "Opening &lt;ID&gt;…" until the list answers and opens the full page, or the drawer for an issue without a project and after 5 seconds. The address keeps the request also when the control that was pressed is gone, such as the command palette after its run.

**In a row,** a click opens and only the arrow unfolds, as two buttons side by side. **The hover card** (`IssuePeek`) shows only where the device can hover. It stands in `document.body`, because a list that moves its rows with a `transform` would misplace it, and wholly below or above the pointer, so that it never takes the click. Its wrapper is a `div`: in a table put it inside the cell.

`tests/pan-8027-issue-drawer.spec.ts` clicks an issue in each place at 1440 and 390 px, and at 1440 px also with Ctrl and with the middle button. A new list of issues gets a row in its table `PLACES`; a place without a link to `/issues/<ID>` says why in `noLink`.

### The top band (PAN-8026)

`IssueTopBand` (`issue-view/IssueTopBand.tsx`) shows, from top to bottom:

1. **The sentence**: headline and next line from `useIssueNarrative` (the words of `issueStateWords`). While the state is not known it says "Checking where this issue stands.", or, when `GET /api/issues/:id` answers 404, that no tracker knows the ticket: the server sends a state only for a ticket that a tracker row, an order book or a pull request brought in.
2. **One button**, at its right end, or none. The pure table `bandSteps` (`issue-view/bandSteps.ts`) lists the candidates, and the band renders the first one that is enabled. The button comes only from the state of the issue (PAN-8089): no card decides it.
3. **Why the issue, an agent or the merge does not go on**, in muted lines: a paused agent with its reason, a stopped agent, a stuck or blocked reason. A reason that the sentence already gives is left out. A second paused agent has its own **Let it continue**, but not beside the question of an agent and not while the list of "Needs you" is read. For an open issue there are also (PAN-8032): what it waits for (`waitSentence`) or that the planner objected, with **Why it waits**, which opens the Overview; and "The sequencer thinks this issue is out of date." with **Close issue…**, which asks first. Before the merge, an issue that blocks main says that its pull request merges on its own.
4. **The question cards**: every Needs-you item of the issue that a card can answer (`itemsOfIssue`, `isAnsweredOnCard`), also a question whose window was closed without an answer (`withPutAside`; the other lists leave it out), with **Accept N recommendations** above two or more agent questions.

**Cards never decide the button (PAN-8089).** The cards stand below the sentence and the button, over the full width, so a card that arrives later moves neither. There are two kinds of cards:

| Card | Which | Sentence | Button |
| --- | --- | --- | --- |
| an agent card: an agent of the issue waits for an answer | a subject of the card has the source `agent` | "The agent has a question" and "Work waits until you answer."; a state that already says what a person has to do, such as a refused merge, keeps its words | a step of the issue itself, outlined; nothing that acts on an agent |
| every other card: it only names the issue | a request of the Flywheel, a question in passing, a question of a conversation, a sign-in | unchanged; above any card "Nothing needs you." keeps its space and does not show | unchanged |

A card has no link to the tracker page of its own issue (`isSamePage` in `lib/issueLinks.ts`); a link to a pull request or to another issue stays.

The steps of the issue itself are **Start work**, **Plan and start…**, **Merge to main**, **Open pull request**, **Close out**, **Reopen**, **Release for pickup** and **Unpark**. While an agent waits, the phase is the one the issue has without the question, because the phase `INPUT` would hide what the issue could do. An agent waits when there is an agent card, a need `awaiting_input` or the phase `INPUT`.

The band takes a stopped or waiting agent from the store and never waits for the list of sessions (`GET /api/command-deck/activity/:id`), so a late or failed answer of that route changes no button (PAN-8092). The agent that counts as stopped is `agent-<id>` unless its role is `plan`, else `strike-<id>`; slots and workers never count. It is stopped when its status is not `running`, `starting` or `unknown` and it has no pane in a state other than `exited`; the need also waits until the state of the issue is known and is neither merged nor closed. Every agent of the issue in the store that has pending input gives the need `awaiting_input`, also before its session is listed.

The button, first match wins. While an agent waits for an answer and its card shows, or the answer was just given, only the steps of the issue itself are left of the result, outlined:

| Condition | Button |
| --- | --- |
| Overdeck does not know the state yet | none |
| the issue is parked | **Unpark**. Start is in the Actions menu |
| closed or cancelled | **Reopen**, outlined |
| an agent waits, and the list of "Needs you" is still being read | none: a card for the question may arrive |
| an agent is paused | **Let agent continue** |
| an agent waits, the list is read or could not be read, and no card shows what it asks | **Open conversation** |
| an agent is stuck (state of the issue) or stopped (the store, above) | **Recover agent**, else **Restart agent…**; outlined while a review runs |
| something blocks the merge | **Open pull request**, outlined |
| changes requested, and a work agent is live | **Tell the agent to fix them**; after the press, the text "Sent to the agent" until the state changes or another review finds problems (`fixFindingsPress.ts`), so one press sends one message |
| anything else | `issueNextSteps` (below): the filled ones first, then the outlined |

`issueNextSteps(phase, pickup)` (`issue-view/issueNextSteps.ts`). `pickup` comes from `pickupStatusKey` (`components/backlog/pickupStatus.ts`), first match wins: ruled out, parked, objection, not ready (also an epic), no plan, not released, pickable. "Released" is the `released` label, or Flywheel auto-pickup on, or membership in an active order book — the same rule as `isAutoPickable` (`src/lib/backlog/pickup.ts`). `GET /api/backlog/issue-state` returns `autoPickupBacklog` and `activeBookMember` for it.

| Phase | Candidates, in order |
| --- | --- |
| `QUEUED_FOR_PLAN` | **Plan and start…** filled; **Start work** outlined |
| `PLANNING` | **Accept plan** filled |
| `PLANNED_IDLE`, not released | **Release for pickup** filled; **Start work** outlined |
| `PLANNED_IDLE`, pickable | **Start work** outlined |
| `PLANNED_IDLE`, parked, ruled out or objection | none |
| `PLANNED_IDLE`, not read yet | none; the place of the button stays empty, so that **Start work** never turns into **Release for pickup** (PAN-8089). It lasts at most 5 seconds: then the read counts as failed, and is made again after 30 seconds (PAN-8078) |
| `PLANNED_IDLE`, anything else, also after a failed read | **Start work** filled |
| `WORK_RUNNING`, `INPUT` | none |
| `REVIEW_RUNNING` | **Open pull request** outlined |
| `CHANGES_REQUESTED` | **Resume** filled; **Restart agent…** outlined |
| `STUCK` | **Restart agent…** filled |
| `READY_TO_MERGE` | **Merge to main** filled; **Open pull request** outlined |
| `MERGED` | **Close out** outlined; none while the issue will close by itself |

A registry action is rendered by `IssueActionMenu mode="next-step"` with `trigger={false}`, because only its `IssueActionDialogHost` shows the dialogs that Merge and Restart open.

**After an answer** the sentence is "Sending your answer…", then "Your answer was sent", until the state no longer asks (`useSentAnswer`). An answer that did not arrive brings the card back.

**A card and the popups.** A mounted `QuestionCard` holds the app-wide popups of exactly the subjects that it answers (`lib/loop/loopPopupHold.ts`) and takes their toast away, so nothing lies over it. A question of another issue still opens its popup. Home (`useHomePopupHold`, PAN-8037) holds them for every row it will show, also for one that waits for its place, and for 5 s for one that the page knows before the server's list has it; while it reads what needs the person, it holds all. A popup opens one render after its question is known, so that a card can claim it first. An answer that did not reach the agent stays on the card with the choice, the typed text and the reason. See "Board decisions" in [DASHBOARD-ARCHITECTURE.md](DASHBOARD-ARCHITECTURE.md#board-decisions-pan-6511).

### The keys of Home and the drawer (PAN-8037)

Home and the issue drawer take the same keys. Each key presses the button that a mouse would press; the modules are in [Answer keys](DASHBOARD-ARCHITECTURE.md#answer-keys-pan-8037).

| Key | Home, on the selected row | The drawer |
| --- | --- | --- |
| `↓` `↑`, `J` `K` | select the next or previous row; `↓` also selects the first row from the empty message box | scroll |
| `1`–`9` | pick an answer | the same |
| Enter | send a complete answer, else open the row | send a complete answer |
| `A` | approve the plan, allow the request once, or confirm a careful answer | the same |
| `R` | go to the text field; Escape leaves it | the same |
| `S` | start the issue, or ask how to plan it | the same |
| Escape | end the selection | close the drawer |

- **Which question a key answers.** In the drawer, and in a row with several questions, it is the one that has the focus, else the first without an answer.
- **The next row.** After an answer it is the next row of the same section without an answer, else the last such row before it, else none. A row whose issue has another question stays selected. When a question goes away while the person writes a reply to it, no row is selected, so the next letters press no key on another question.
- **While Home holds its rows** ([PAN-8285](#rows-keep-their-places-while-a-page-reads-pan-8285)), the row with the focus counts as in use: the list stays held, and news waits behind **n changes · Show**. When another row of the same issue takes the place of the selected one, the selection stays there, for example when its question becomes known. After an answer or a start it goes to the next row, although the answered row keeps its place. A row of an issue that has left its group (`moved:<ID>`) takes only Enter. The keys reach only rows that are drawn; **Show** brings the others.
- **A digit never sends** an answer that a click would send at once: it moves the focus to the choice, and Enter sends it. A held key does nothing again, except moving.
- **A refused answer** comes back to its row with the reason and the text. The selection stays where the person is.
- **A mouse click selects nothing.** Without a selected row, letters go to the message box, `?` too. No key merges.

### Why it waits, and Plan ahead (PAN-8032)

Both took over the pickup chip, the pickup panel and the side panel of the Backlog page.

**Why it waits** (`components/backlog/WhyItWaits.tsx`) stands in the Overview after the text of an open issue. In order:

1. The sentences of `page/whyNotRunning.ts`: what holds the issue back, with the word of each other issue.
2. The planner's objection, when there is one: **Read the objection**, **Dismiss it**, **Park the issue** (one request).
3. Who can start when it lands, and who also waits for it. Each number opens its issue.
4. **Show on the map**, for a ranked issue: `navigateToBacklogMap` closes the drawer and opens the full map (see "The Backlog page" in [BACKLOG-SEQUENCING.md](BACKLOG-SEQUENCING.md#the-backlog-page)).
5. The corrections (`WhyItWaitsCorrections.tsx`): **Must land first**, **Code areas** and **Order book**, then **Its place**.

An epic has only the sentences, the map and what must land first. An issue that is not ranked has the sentences, the order book and "Not ranked yet". An issue in flight waits for nothing, so the part is then headed **Code areas** and holds only those and the map. When the merge of an issue before it was taken back, the part is headed **What came before it** and says so first (PAN-8314). A finished issue has no part and makes no request.

It reads `GET /api/backlog/sequence?issue=<ID>` (`useIssueSequence`): the issue with its neighbours, not the whole backlog. Every write uses the `project` of that answer, never one guessed from the prefix. After a failure the reads wait 30 seconds (`lib/readAgain.ts`), also over a change of the tab; **Try again** asks at once.

**Plan ahead** (`IssueActionMenu/PlanAheadItems.tsx`) is a group of the Actions menu in the drawer and the issue tab. It is not in the registry, because it needs a read for each issue and the registry runs for every row of many lists.

| Stage (`pickupStageFor` of the derived state) | Items |
| --- | --- |
| open: backlog, parked, planned, unknown | **Release, start in its turn** (planned, no epic; writes `ready` and `released`), **Take back the release**, **Ready to be picked up**, **Park** or **Unpark**, **Its turn** (In order, First, Never), **Plan again…** (planned), **Blocks main** |
| picked up: working, in review, changes requested, ready | **Blocks main** |
| finished: merged, closed | none |

The stage comes from the derived state, never from the server's `inPipeline` field, which only says that a workspace folder exists (PAN-6327 D-14). `planned` of `GET /api/backlog/issue-state` is true when a spec exists in the plan home of the main checkout or, while the issue is in flight, in the `.pan/specs/` of its workspace, or of the `pan_records.repo` sub-repo there for a polyrepo project (PAN-5928).

All writes go through `components/backlog/pickupWrites.ts` (`writePickupLabels`, `writePickupGate`): one request, one message, and then the readers of the issue ask again. A press closes the menu, so a write must not depend on a component of the menu.

`POST /api/backlog/sequence/labels` answers 409 with the reason when the tracker did not take a label, and it patches the server's cached row with the labels that it wrote. So the next read is right without a tracker poll, and the state of the issue follows as an event. Until then the top offers **Unpark** from the settings alone. **Park** does not need a label: where Overdeck sets none (a tracker other than GitHub, or a ticket it never labels), it writes the issue's line into `.pan/parked.md`, and the toast shows the note of the answer. **Release** and the other switches answer 409 there ([Parked](BACKLOG-SEQUENCING.md#parked)).

### The message box (PAN-8026)

`IssueMessageDock` is the last child of `IssueDetail`. The pure `dockMode(entry, view, session, folderFailed)` (`issue-view/dockMode.ts`) decides what it shows. The session is the one that the Conversation tab shows, so nobody writes to an agent that they do not see.

| Tab and session | Message box |
| --- | --- |
| Conversation, view Conversation, with a session | none: the transcript has its own |
| Conversation, view Terminal, with a session | none: the terminal is the input |
| Folder, with a live session | none: the terminal in the tab is the input of that session |
| any other tab, and Short, with a live session | the full message box of that session, under "To &lt;session&gt;" and **Open conversation** |
| any tab without a session; any other tab, and Short, with an ended one | the first-message box: a message starts a conversation about the issue, in the issue's workspace when it has one |
| the session runs on another machine | the line "It runs on another machine." and **Open** |

Drafts belong to the conversation, so a text that you typed is still there on the next tab. A failed message stays above the box with its reason, **Copy** and **Discard** (`chat/FailedMessages.tsx`). **Resend** is there only when a second try is safe and can succeed: not when the server refused the message for good, and not when nobody knows whether an agent got it, because a second one could arrive too (`lib/composerSend.ts`). Opening an issue never moves the focus into the box. While the whole issue scrolls, the box stays at the bottom of the shell (see [One view, two shells](#one-view-two-shells-pan-5246)), and its divider lets it take at most 70 % of the shell, not of the issue, which is higher.

### Opening tab (PAN-6326)

The tab an issue opens on when no tab is named is chosen by one pure function, `openingIssueTab` (`components/issue-detail/issueTabs.ts`), used by both shells. First match wins:

| # | Condition | Opening tab |
| --- | --- | --- |
| 1 | an agent of the issue waits for the operator (`attention === 'needs-you'`, or a live agent has `hasPendingQuestion === true`) | conversation |
| 2 | an agent of the issue is live | conversation |
| 3 | the derived state is `working`, `in-review` or `changes-requested` | conversation |
| 4 | the derived state is `planned` | plan |
| 5 | anything else (`backlog`, `parked`, `ready`, `merged`, `closed`, or no derived state) | overview |

An explicit tab always wins over this rule, in order: the URL's `?tab=`, then a tab a caller passed to `openIssue`, then the rule above.

The URL carries `tab=` only once a tab is explicit; opening an issue with no named tab writes `?issue=<id>` with no `tab=`. A link opened later with no `tab=` therefore chooses the opening tab again, from the issue's state at that time.

Before the store is bootstrapped, a shell with no explicit tab shows Conversation, and chooses the opening tab once bootstrapping completes. A cold page load of a link with no tab can therefore switch from Conversation to another tab one time; this is accepted.

The Stage issue tab ignores, and does not write, a `?tab=` that belongs to another issue's cockpit route, so a newly mounted pane does not inherit the previous issue's tab.

- **Pipeline strip** — `IssuePipelineStrip`, row C of the header. The six phases are compact buttons; a phase is enabled only when an agent with that phase's role exists, and a click opens that agent's conversation. The Review button shows `<done>/<total>` reviewers once review has started. The status sentence is not here but in the top band. After failing checks and the review states, and without a running work agent, that sentence uses the badge's words for Building, Waiting and Stalled, and the next step names the reason (PAN-7562). With failing checks the headline stays `Automated checks are failing (…)`; when no agent works and the conversation waits or the issue is stalled, the next step gives that reason in place of `The crew fixes the checks before anything ships.` (PAN-7582). A button's look is its kind; the first match wins:

  | Condition | Kind | Glyph | Title |
  | --- | --- | --- | --- |
  | an agent of this phase is paused | `paused` | pause icon | `<Label> agent is paused` |
  | an agent of this phase waits for the operator's answer (`hasPendingQuestion`), amber (PAN-6327 D-11) | `waiting` | message icon | `<Label> agent is waiting for your answer` |
  | the phase's agent is live | `live` | pulsing dot | `<Label> is running` |
  | rail state `attention` | `attention` | alert icon | `<Label> needs a look` |
  | rail state `done`, or phase `done` with rail state `current` | `done` | check | `<Label> finished <date>`; for `done`/`current`: `Merged. Close-out has not run yet.` |
  | rail state `current` | `next` | hollow ring | `<Label> is next. No agent is running.` |
  | rail state `pending` | `pending` | small dot | `Not started` |
- **Checks chip** — `IssueChecksChip` renders when the issue has a PR, in every state, and opens the verification gates in a popover. Before a PR exists it is omitted; Overview › Verification shows the gates in every state.
- **Top band** — `IssueTopBand`, under the strip, above the tabs, on every tab (see [The top band](#the-top-band-pan-8026)).
- **Tabs** — one tab set, Overview first (PAN-6327 D-8); the tab an issue opens on is chosen by `openingIssueTab` (see Opening tab): Overview, Conversation, Tasks, Plan, Changes, Repositories (issues over several repositories only), Activity, Decisions (Deft issues only), Discussion, Team (projects shared with a team only), Skills, Folder (the full page of an issue that has a folder). Entry ids: `overview`, `session`, `tasks`, `plan`, `changes`, `repositories`, `activity`, `decisions`, `discussion`, `team`, `skills`, `folder`. Overview was labelled Details; its id and values did not change. The strip wraps to a second line instead of scrolling sideways (PAN-7060). There is no second state field: a view is selected by the tab value itself, resolved by the one pure function `resolveIssueTab`, which maps every value either shell has ever accepted to an entry and a view. When no tab is named, or the named value is unknown, both shells open on the tab `openingIssueTab` chooses (see Opening tab); with no agent, Conversation shows the start surface.

| Tab value | Entry | View | Both shells pass |
| --- | --- | --- | --- |
| `conversation` | `session` | conversation | `conversation` |
| `session` | `session` | conversation | `conversation` |
| `short` | `session` | short | `short` |
| `terminal` | `session` | terminal | `terminal` |
| `tasks` | `tasks` | none | `tasks` |
| `plan` | `plan` | map | `plan` |
| `prd` | `plan` | prd | `prd` |
| `files` | `changes` | files | `files` |
| `changes` | `changes` | files | `files` |
| `code` | `changes` | checks | `checks` |
| `checks` | `changes` | checks | `checks` |
| `artifacts` | `changes` | artifacts | `artifacts` |
| `repositories` | `repositories` | none | `repositories` |
| `gather` | `repositories` | none; the gather panel is open above the tab | `gather` |
| `activity` | `activity` | feed | `activity` |
| `timeline` | `activity` | feed | `activity` |
| `history` | `activity` | history | `history` |
| `discussion` | `discussion` | none | `discussion` |
| `decisions` | `decisions` | none | `decisions` |
| `skills` | `skills` | none | `skills` |
| `folder` | `folder` | none; Overview in a drawer of an issue with a project, and for an issue without a folder | `folder` |
| `overview` | `overview` | none | `overview` |
| `costs` | `overview` | none | `overview` |
| `ship` | `overview` | none | `overview` |
| none, or an unknown value | `session` | conversation | `conversation` (the Stage tab); the drawer opens Conversation without `?tab=` and shows `TabPlaceholder` for an unknown value |

`changes`, `code`, `timeline`, `costs`, and `ship` are the old cockpit's values; both shells accept them.

- **Conversation tab** — `DrawerAgentSession` in its `conversation-header` layout: a header row (the agent's name with a menu of every agent on the issue, workers included; the Conversation/Short/Terminal toggle; Tools) and a meta row (status, branch chip with a copy-branch button, model and harness, cost, agent id, start time, and for a live agent when it last did something, such as "active 4m ago", from `useLastActive`), then the reviewers row while a review agent is selected, then the transcript. Above the header, `IssueSessionList` lists everyone who worked on the issue, who wrote the work first, with what each one did; one click opens a row (PAN-7324). A row also names the harness and model, and a live agent's row says when it was last active; the start is then in its tooltip (PAN-8031). `useLastActive` (`lib/useLastActive.ts`) selects whole minutes, so that the events of an agent do not render the list. The list includes a conversation of this machine that only ran in a checkout of the issue ("Ran in the web checkout"), and a linked machine's conversation that names the issue ("On studio · names ABC-123"); a checkout row comes after all others that are equally live, so it is not the default while another one is there (PAN-8029). Above the transcript of a linked machine's conversation, `LinkedMachineNotice` says where it runs, with **Open on &lt;machine&gt;**; its message box is off without a live session. **Link a conversation** under the list links an earlier one. Below 640 px the pane keeps a height of 400 px, because the virtualized transcript needs one; the shell scrolls to it and to its own message box. Conversations are in the same menu and render their own row (`useIssueConversations`, PAN-6824). `GET /api/issues/:id/conversations` (`listConversationsOnIssue`, `src/lib/overdeck/issue-conversations.ts`) finds them: rows linked to the issue, its reviewers, (planning commits on the default branch do not count: adding an issue to an order book is no work on it) the sessions that signed the commits of its pull requests (`Overdeck-Conversation` and `Overdeck-Agent`, read from the clone), the conversations that opened or were given a pull request on `feature/<id>`, `feature/<id>-…` or `strike/<id>`, and those with cost on the issue. Archived rows and rows of other issues count, and such a row names its other issues. The Flywheel's own conversation counts only for commits it signed. The default is a live work agent, then a live conversation that is linked or wrote the commits, then an ended work agent, then the conversation that wrote the commits, then the other agents, then an ended conversation. The start controls stay above the transcript of a conversation that only visited the issue. The start surface with "No agent has run on this issue yet" shows only when the endpoint has answered and found nobody; with an ended agent selected it shows the start or resume row under the meta row. When the issue has an open PR and no agent, the start surface names the PR and gives the pick-up fix (`noAgentPrNotice`, PAN-5934).
- **Plan tab** — views Map (`DrawerPlanPanel`, unchanged) and PRD (the PRD rendered inline, not in a dialog). Tasks keeps its own tab entry. The PRD view renders the PRD as a document, so PRDs over 50,000 characters still render as formatted markdown (up to 500,000; PAN-6382).
- **Changes tab** — views Files (`ChangedFilesView`), Checks (`IssueChecksPanel`, the PR's check runs), and Artifacts (`DrawerArtifactsPanel`). Above the views, on each of them, `IssueMergeFacts` is one line (PAN-8031): whether the pull request can merge, its link, the branch, pushed or not, the commits ahead, how far the branch is behind its target (`targetText`, the text of the tab Folder, from the same `['workspace-registry', <id>, 'git']` query), and the merge batch (`useUatTrainMembership`). What Overdeck does not know is left out. A merged issue shows only "Merged", the link and the branch name, because the forge deletes the branch. An issue over several repositories has these facts in Repositories. A read that failed is tried again after 30 seconds, also when the tab is opened again.
- **Repositories tab** (PAN-8029) — `RepositoriesTab`, for an issue over several repositories: **Part of** for each kept epic that lists the issue, the merge status (merged count, one row per pull request that cannot merge or can merge now, the note on who sets the tracker's status), the repository table (`workspace/TicketRepositoryTable.tsx`: branch, pull request, checks, review, merge; a row opens to its files and diffs), **Gather PRs by key**, **Add repository** and the ticket facts. `useIssueRepositories` reads `GET /api/issues/:id/members` and says `several`, `one`, `loading`, `unreadable` or `failed`. The strip lists the tab for `several`, and for `unreadable` (a damaged membership record, 409) when the project is known. With `one`, `shownIssueTab` shows Overview for an address that names the tab, and the address keeps its value. `failed` means that no read has answered yet and the last one failed: the tab of such an address says so, with **Try again**, and the page asks again every 30 seconds (`MEMBERS_RETRY_MS`); an issue opened on another tab does not get the tab. Keep `failed` while a new try runs, and keep `retryOnMount: false` in `useIssueMembers`: a state that goes back to `loading` or counts as `one` swaps the tab for Overview and back, each swap mounts a reader, and each reader asks at once (about 100 requests a second). **The gather panel** (`workspace/GatherTicketWork.tsx`) reads the raw value `gather`, not the shown tab, so it opens for one repository too, with Overview under it. `IssueDetail` renders it above the tab's body, so it stays mounted when an attach turns one repository into several; closing it selects `repositories`.
- <a id="folder-tab"></a>**Folder tab** (PAN-8030) — `FolderTab`: the git, run and open cards (`WorkspaceActionBand`, see [Quick-action band](WORKSPACES-AND-PROJECTS.md#quick-action-band-pan-3331)), the terminal of the session that the Conversation tab shows, the run terminal above it while the app runs, the notes (`WorkspaceMemory`) and **Timelapse**. It took over the workspace page of an issue; only a folder without an issue keeps that page. The registry row decides: an issue with an active row in `GET /api/workspace-registry` has a folder, and the strip lists the tab last. Only the full page has it. In the drawer the value `folder` shows Overview and the address keeps it, so **Full page** lands on Folder; the drawer of an issue without a registered project has the tab, because that issue has no full page. Each run that somebody asks for (Run, Restart, one that was live already, the palette command) scrolls its terminal into view (`takeRunToShow`); opening the tab does not. A read that fails says so in the tab, with **Try again**. While the folder list has failed, Folder has no terminal, so a live session gets the message box under the tab (PAN-8079); while the list still loads there is no box. The page asks for the folder's detail again every 30 seconds until it answers. `IssueDetail` reads the list and passes the row or its state; do not read it inside the tab, because each new reader of a failed query asks at once. Every reader of the query key `['workspace-registry']` must throw on a failed answer: one that returns `[]` makes the folder look absent for all of them.
- **Activity tab** — views Feed (`HappenedFeed` followed by `DrawerActivityPanel`) and Status history (`ActivityTab`). `DrawerActivityPanel` reads the issue's stored timeline, `GET /api/issues/:id/activity` (7 days, PAN-6732), not the browser's recent-activity cache. The lines that start with `Review route:`, and the verdict lines of those reviews, have no 7-day limit (PAN-7867). A line from another day shows its date before the time. A start or resume that an integration launched and that failed has an error line `<ID> did not start: <reason>` there, with secrets removed (PAN-7877).
- **Decisions tab** — `DeftDecisionsTab`, listed only for a Deft issue; `tab="decisions"` renders it for any issue, in either shell.
- **Skills tab** — `IssueSkillsTabPanel` is mounted only while the tab is selected, so opening the drawer fetches nothing. The tab badge reads the react-query cache (`useIssueSkillOverrideCount`) and never fetches. The tab hides itself for an issue that no registered project owns.
- **Overview tab** (id `overview`) — `IssueDrawerDetails`. The two-column layout switches by container width (not viewport width): a `@container` wrapper with a child grid at `@[900px]:grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)]`. Left column, in order: a line with the assignee and **Part of** for each kept epic that lists the issue; **The issue** (`IssueText`: the text of the issue, in every state; more than 480 px folds with **Show all**); **Why it waits** (see [below](#why-it-waits-and-plan-ahead-pan-8032)); **Latest** (`LatestWork`: how long the agent has worked, the five newest entries of the session that the Conversation tab shows, newest first, **The whole story**, which opens Short, and the issue's open browser pages; without a session "Nothing has happened yet. What the agents do shows up here."); a Time section (`IssueTimes` with its table, `drawer-details-time`; see [The words and the times](#the-words-and-the-times-pan-7616-pan-8028)); the pipeline as a table (phase, agent with a model/harness line, outcome with a live duration, a per-agent cost column, a Total row, Open conversation), with `DeftSubagentRows` and a cost-breakdown disclosure (`CostsTab`) under it; the review specialists; the Deft panels (`DeftGatesPanel`, `DeftReviewCyclePanel`); a Ship section (`ShipProgress`, the PR diff size and merge commit, or a **Create PR** compare link while no pull request exists and the tracker is GitHub, `DeftDeliveryChip`); linked conversations (only with a PR); and live activity with a link to the Activity tab. The right column is these headed sections, then a link to the Skills tab (PAN-6327 D-10): **Verification** (the gates as rows, with **Open checks**, which opens Changes › Checks), **When it merges** while the issue is in flight (`WhenItMerges`, PAN-8036: Auto or Hold) and **Workspace** (the path and open-in picker, the no-workspace line, for a gathered issue with one repository the note **Gathered from an existing PR** with its branch, **Add repository**, **Gather PRs from other projects**, which selects `gather`, **Folder**, which opens the tab Folder, when the issue has a workspace). **Test stack** (`UatEnvironmentPanel`, PAN-8031) has the app link, or **Start and open the app** while the stack is stopped, the API link and a link for every other service of the workspace (under the same rule as the API link), the services with the reason of a broken stack, and every action once (`allUatActions`): logs, start, restart, rebuild, stop, state folder, stack name, **Rebuild & start** while the issue's action list offers it (PAN-8084), and **Remove workspace** last. Its question (`removeWorkspaceQuestion`) names the folder, the agents that run now, and the order: the server looks for unsaved work before it ends anything, and once more after the agents ended (see [MERGE-WORKFLOW.md](MERGE-WORKFLOW.md#before-a-workspace-is-deleted-pan-7304)). A refusal (409) is a toast with the server's text that stays until it is closed. While an action runs, all of them wait. The part is absent without a workspace or a stack. The Active agent card is gone (D-9): its facts are in the pipeline table and the conversation header, its message box is the one at the bottom of the tab, and its Resume is the **Resume** action in the Actions menu. In the Stage tab the launch composition (Launch, Agents, Quick tools, Conversation timeline) is the last block, spanning both columns (`detailsFooter`); the drawer has none. A closed issue (by derived state or by the tracker row) has nothing left to open a PR for or to wait for, so the Create PR link and **Why it waits** are hidden (PAN-5310).
- A phase with a live backend pane and no agent record (D-13) renders as live in the pipeline strip and has a row in the Overview pipeline table showing the pane's model and harness; its conversation is not opened from the issue view.

Conversation, Short and Terminal are view modes of one agent-session surface, switched with the shared segmented `components/shared/ViewToggle.tsx` control. Short renders `WorkStory` in the place of the transcript. `IssueDetail` owns the selected-agent state.

**Where the crew spine and the awareness rail went.** The old Stage cockpit had a left crew spine (the issue's sessions, `IssueTreeLane` / `AgentsLane`) and a right awareness rail (Now, Run details, Gates, Cost, Environment, Recent activity). Both left the issue view. The Command Deck's own issue tree lists the sessions, and its rows exist because a backend pane exists (`/api/session-trees`, pane-driven since PAN-3917); that is the operator's reason the crew spine could leave the issue view. Inside the view, the conversation header's agent menu lists every agent and the Overview pipeline table shows one row per phase. The awareness rail's cards moved: **Now** → the top band; **Run details** → the conversation meta row (model, harness, start) and Overview › Workspace (path, open-in); **Gates** → Overview › Verification and the strip's checks chip; **Cost** → the header's cost chip, the pipeline table's cost column, and the cost breakdown disclosure (`CostsTab`); **Environment** → Overview › Workspace › Preview; **Recent activity** → Overview › Live activity and Activity › Feed.

Where each of the 16 console sections lives (the same elements also render in the Stage tab):

| # | Section | Home in the drawer | Tab |
| --- | --- | --- | --- |
| 1 | `DrawerActionBar` | the header row | any |
| 2 | `PhaseTimeline` | the wrapper around `IssuePipelineStrip` | any |
| 3 | `DrawerTabs` | under the strip | any |
| 4 | `DrawerPickupSection / PickupGateControls` | Overview › Why it waits | `overview` |
| 5 | `DrawerWorkspaceSection` | Overview › Workspace | `overview` |
| 6 | `UatEnvironmentPanel` | Overview › Test stack | `overview` |
| 7 | `DrawerActiveAgent` | the Conversation tab: an inner wrapper of `DrawerAgentSession`, whose element carries the `#active-agent` scroll target in the drawer (PAN-6327 D-9) | `session` |
| 8 | `DrawerPausedBanner` | the top band: the lines that say why an agent or the merge does not go on | any |
| 9 | `DrawerVerificationGates` | Overview › Verification | `overview` |
| 10 | `DrawerReviewSpecialists` | Overview, Review section | `overview` |
| 11 | `DrawerTasksList` | the Tasks tab (inside `IssueTasksBody`) | `tasks` |
| 12 | `DrawerPlanPanel / XBriefViewer` | Plan › Map | `plan` |
| 13 | `DrawerArtifactsPanel` | Changes › Artifacts | `artifacts` |
| 14 | `DrawerActivityRail / DrawerActivityPanel` | Activity › Feed, and Overview Live activity | `activity`, `overview` |
| 15 | `DrawerAgentSession` | the Conversation tab | `session` |
| 16 | `StartAgentCta` | the Conversation tab's no-agent start surface | `session`, no agents |

Markers outside the inventory that also keep a home: `SpecialistStrip` (the reviewers row on the Conversation tab), `SkillOverrides` (the Skills tab panel), `ChangedFilesView` (the Files tab) and `Header bar` (the drawer `<header>`).

Where each of the 21 cockpit sections lives. "Marker file" holds the literal `data-section="<name>"` and is the row's `home` in `inventory.ts`. Every home except row 1 is visible in both shells.

| # | Section | Visible home | Tab value | Marker file |
| --- | --- | --- | --- | --- |
| 1 | `Header bar` | the Stage `<header>` around `IssueTitleRow` (the drawer `<header>` carries the same attribute outside the console list) | any | `Stage/cockpit/IssueMissionControl.tsx` |
| 2 | `NeedsYouSlot` | the top band: the question cards | any | `issue-view/IssueTopBand.tsx` |
| 3 | `StatusNarrative` | the top band: the headline and the sentence | any | `issue-view/IssueTopBand.tsx` |
| 4 | `Pipeline Band` | a `contents` wrapper around the strip's `PhaseTimeline` wrapper | any | `issue-detail/IssueDetail.tsx` |
| 5 | `AgentsLane` | the conversation header row: agent name and the menu of every agent | `conversation` (an agent exists) | `drawer/DrawerAgentSession.tsx` |
| 6 | `SessionPanel` | a `contents` wrapper around the conversation body | `conversation` (an agent exists) | `drawer/DrawerAgentSession.tsx` |
| 7 | `StackDrawer` | Overview › Test stack: the stack state and its buttons (PAN-8084) | `overview` (a workspace exists) | `CommandDeck/UatEnvironmentPanel.tsx` |
| 8 | `Detail Tabs` | a `contents` wrapper around the tab strip's `DrawerTabs` wrapper | any | `issue-detail/IssueDetail.tsx` |
| 9 | `CrewStage` | Overview › Pipeline: one row per phase | `overview` | `issue-detail/IssueDrawerDetails.tsx` |
| 10 | `UatEnvironmentPanel` | Overview › Test stack | `overview` | `CommandDeck/UatEnvironmentPanel.tsx` |
| 11 | `HappenedFeed` | Activity › Feed, above the log | `activity` (the feed has a line) | `Stage/cockpit/HappenedFeed.tsx` |
| 12 | `NowPanel` | the top band itself | any | `issue-view/IssueTopBand.tsx` |
| 13 | `PickupGateCard` | a wrapper around Overview › Why it waits | `overview` | `backlog/WhyItWaits.tsx` |
| 14 | `PlanMapCard` | a `contents` wrapper around Plan › Map's plan panel | `plan` | `issue-detail/IssueDetailTabBodies.tsx` |
| 15 | `IssueBlockerSpotlight` | the top band: the reason of a stuck agent or a merge blocker | any | `issue-view/IssueTopBand.tsx` |
| 16 | `Session tab` | a `contents` wrapper around the Conversation tab body | `conversation` | `issue-detail/IssueDetail.tsx` |
| 17 | `Changes tab` | a `contents` wrapper around the Changes tab body | `files` | `issue-detail/IssueDetail.tsx` |
| 18 | `Plan / Activity / Discussion tabs` | `contents` wrappers around the Plan, Activity and Discussion bodies | `plan`, `activity`, `discussion` | `issue-detail/IssueDetail.tsx` |
| 19 | `Cost / Artifacts / Ship homes` | Overview › Ship section, and a `contents` wrapper around Changes › Artifacts | `overview`, `artifacts` | `issue-detail/IssueDrawerDetails.tsx` |
| 20 | `TasksRail / TasksTab` | a `contents` wrapper around the Tasks tab body | `tasks` | `issue-detail/IssueDetail.tsx` |
| 21 | `Awareness rail` | Overview, the right column wrapper | `overview` | `issue-detail/IssueDrawerDetails.tsx` |

The conversation panel distinguishes loading from settled empty states. The awaiting-payload skeleton means the transcript has not arrived and makes no claim about its contents. “How can I help you?” means the first payload arrived and confirmed an empty live conversation. “Starting…” means a new session remains within its spawn window. The orphaned state means a non-live session loaded with no saved activity. The fetch-failed state offers Retry because the request failed and the saved history may remain intact. “Failed to start” shows the recorded spawn error and wins over the greeting: a Claude Code harness that exits before its prompt appears (the launcher's keep-alive loop still holding the pane) is recorded as a spawn error carrying the pane's last output, so an empty live pane never reads as a fresh conversation (PAN-3827). A launcher that exits before the harness starts (an unreadable launch-context file) is recorded the same way. On Herdr the launcher execs Claude Code with no keep-alive loop, so there the readiness wait reads the visible screen through the backend and a pane that is gone or exited at the deadline (per `isAlive` in `liveness.ts`) is recorded the same way (PAN-3921). A liveness probe that fails at the 30-second deadline records nothing, and the error clears once the conversation is resumed or otherwise confirmed running.

To add or move an issue-view section without losing an existing surface:

1. Add the legacy or new section to `inventory.ts`, including its density and owning component. If it is a sub-section of a shared component, add it to that component's section constant and therefore `SECTION_INVENTORY`.
2. Add the section name to every intended density in `DENSITY_SECTIONS`.
3. Render the matching `data-section` attribute on the real visible element. Do not satisfy the gate with hidden marker elements. For a section the two shells share, add one wrapper per name; write `data-section` first in the tag and keep the word `hidden` out of that tag.
4. Add or update the component test, then run `tests/unit/dashboard/frontend/issue-view-no-loss.test.ts` and `IssueView.test.tsx`. The drawer's markers are checked per tab by `IssueDrawer.test.tsx` (`renders every console inventory marker on a visible element`) and the Stage tab's by `IssueMissionControl.sections.test.tsx` (`renders every cockpit inventory marker on a visible element`); add a new section to the matching table.

The no-loss tests are a surface lock. The root test fixes the historical inventory, requires unique names and valid owning files, and fails when an old surface disappears. The frontend render test requires every inventory entry to have a declared density and rejects hidden section markers. A refactor is complete only when each old action, status, route, view, and affordance still has a real home.

### Ended session outcomes (PAN-4290)

Every surface that shows an ended session (`SessionNode.presence === 'ended'`, or `isEndedAgent(agent)` for the drawer's `SessionAgent` shape) renders a derived **outcome** in place of a bare "Session ended": AgentStepRow (cockpit and rail, plus the status tooltip), SessionPanel's terminal tab, and DrawerAgentSession's terminal toggle and body. The two surfaces that are not mounted in production, `ConversationTerminal` and `TerminalSessionWrapper`, still route through the same fallback for consistency (D7).

A session reads `presence === 'ended'` only when its backend pane is `exited` or no pane exists at all (PAN-5011, see [TERMINAL-BACKENDS.md](TERMINAL-BACKENDS.md)). A Herdr pane in `done` or `unknown` is `idle`, not `ended` — it keeps its composer open and shows no outcome.

The outcome is computed at render time, in the browser, by one pure function: `deriveSessionOutcome` in `src/dashboard/frontend/src/lib/sessionOutcome.ts`. Nothing about it is persisted — no new store slice, no server-side `SessionNode` field, no endpoint or polling loop (NFR-1, NFR-3). Two adapters, `outcomeFactsFromSessionNode` and `outcomeFactsFromAgent`, turn a `SessionNode`/agent snapshot pair or a drawer `SessionAgent` into the shared `SessionOutcomeFacts` shape; the store-reading hooks `useSessionNodeOutcome` and `useAgentSessionOutcome` (`src/dashboard/frontend/src/lib/useSessionOutcome.ts`) wire the adapters to `useDerivedIssueState` and `agentsById` and return `null` while the session is still live. No surface hard-codes an outcome string (NFR-2).

| kind | label | tone |
| --- | --- | --- |
| `merged` | Merged | quiet |
| `review-approved` | Review approved | quiet |
| `changes-requested` | Changes requested | quiet |
| `tests-passed` | Tests passed | quiet |
| `tests-failed` | Tests failed | quiet |
| `plan-finalized` | Plan finalized | quiet |
| `stopped-by-operator` | Stopped by operator | quiet |
| `stopped-by-close-out` | Stopped by close-out | quiet |
| `handed-to-review` | Handed to review | quiet |
| `ended-unexpectedly` | Ended unexpectedly | attention |
| `ended` (the fallback) | Session ended | quiet |

The outcome is picked by a 13-row precedence table, first match wins, with PR-derived outcomes (`Merged`, the review verdict, the test result) ranked above every stop-cause outcome — where the PR and a stop cause disagree, the PR wins (FR-2). `ended-unexpectedly` is the only kind that renders with `attention` tone (the style guide's `--destructive` treatment); every other outcome, and the fallback, renders `quiet` (`--muted-foreground`) — an ended Review row with changes requested is no longer red, because tone comes from the outcome, not from the lossy `status` `normalizeAgentStatus` maps `blocked`/`failed` onto (FR-4).

A work or strike agent that ended cleanly while its issue derives as `in-review`, `changes-requested`, or `ready` shows **Handed to review** (PAN-4398). Those states mean an open PR exists or a review/test pane is live, which is the in-browser evidence that `pan done` ran; the pipeline journal and PR head SHA are server-only, so they are not consulted. A recorded error, or a record still `running` with the pane gone, outranks it and stays "Ended unexpectedly". The row does not check `paused`, so a paused work agent with an open PR shows Handed to review.

`ended-unexpectedly` is claimed only on positive evidence, never on a missing match: a recorded `error`/`failed`/`dead` status, an agent-backed session that ended while its recorded status was still `running`/`starting` (the pane vanished with no recorded stop), or a primary agent (plan/work/strike) that ended cleanly with no outcome while the issue is known to be neither closed, merged, nor (for work/strike) handed to review. A synthesized specialist row (Review/Test, built from PR facts even when no agent ever ran), a worker, a paused agent with no open PR, or any session whose issue state is unknown gets the plain fallback instead (D5) — the operator's complaint was false alarms, and a "no match" default of `ended-unexpectedly` would have recreated it.

A planning node derives Plan finalized from `planningComplete` or, when that is not `true`, from a derived state of `planned` or later (the same set the drawer already used), via `planFinalizedFromState`.

`DerivedPrState.merged` (`packages/contracts/src/derived-issue-state.ts`) is what keeps `Merged` visible after close-out: `deriveState` ranks `closed` above `merged`, so once an issue closes the wire state is `closed` and the row's own `merged` state is gone unless the PR fact carries `merged: true` forward. The field is optional, derived, and `emitOnly` like the rest of `DerivedIssueState` — present only when true, so every existing open-PR fixture stays byte-identical (FR-3, NFR-1).

### A finalized planner is not waiting (PAN-6144)

A plan agent that ends its turn raises the "waiting for your answer" Needs-you item (PAN-2765). After finalize the planner stays at a live prompt on purpose (PAN-3338), so once it has handed off its idle prompt raises nothing. Handed off means complete-planning journaled `planning.finalized` after this planner's current launch, or a work agent launched after it (`plannerHasHandedOff`, `src/lib/planning/planner-handoff.ts`). A planner resumed to revise its plan raises the item again until it finalizes again. An AskUserQuestion, a permission prompt, a runtime `waiting-on-human` state or a `pan ask` decision always raises the item; a prose question asked after finalize does not.

### A phase that did not happen

The Plan phase is done only when a plan exists (PAN-7198). The server says so in `DerivedIssueState.plan`:

| `plan` | When | How Plan shows |
| --- | --- | --- |
| `missing` | The workspace is on this machine and has no plan | Skipped: "Started without a plan" |
| `unrecorded` | The workspace is gone, and no plan is on disk or on the remote default branch | Skipped: "No plan is on record for this issue" |
| `planning` | A planner is live and has not finalized a plan | Current |
| absent | A plan exists, nothing has started, or it cannot be known | As the state says |

`planEvidenceFor` (`src/lib/overdeck/derived-plan-fact.ts`) looks wherever the plan route looks: the spec, a workspace draft, the legacy `vbrief/` folders and the remote default branch. `phaseRailState(state, plan)` applies the fact for the strip, the rail, the dots, the peek and the Overview table. `derivePipeline` does the same for the issue tree, and `deriveStageStatuses` for `IssueHeader`. A new surface that draws phases must pass `derived?.plan` too. A skipped phase has a neutral sign, no check mark, and the reason as its tooltip.

When a conversation wrote the issue's commits, the Plan tab says that the issue was built in a conversation without a plan, with a link to it (`IssueNoPlan`, PAN-7324). Below that it shows what the conversation worked from: a brief or handoff document that names the issue, or else the first message to it that does, with its date (`readIssueBrief`, `src/lib/overdeck/issue-brief.ts`). Messages are read from Claude Code transcripts only, and each part of a transcript once (PAN-7489). The issue's description always comes last, under its own heading.

Only Plan can be skipped. No recorded fact says that Review or Test did not happen: a merged pull request reports no review state, and no test status is stored.

### Full-screen artifact overlays

The xBRIEF expand controls stay inside the existing `DrawerPlanPanel / XBriefViewer` and `PlanMapCard` sections. The first name is a protected key and stays, although `IssuePlanPanel` now renders the section (PAN-7198). They set `xbriefViewerIssueId`, which opens the globally mounted `XBriefFullscreen` overlay above the current issue surface. It edits a copy of the plan, and the Plan tab shows the same draft. The overlay is an interaction layer, not another density section, so it does not belong in `ISSUE_VIEW_INVENTORY` or `DENSITY_SECTIONS`.

The tasks and PRD resource chips follow the same global-mount pattern with their own store fields. Keep the originating chip or expand control inside its protected section, and keep overlay hosts beside `IssueDrawer` in `App.tsx`.

## Issue action registry contract

Every issue-action surface renders from the single executable registry in `src/dashboard/frontend/src/lib/issueActions.ts`. Surfaces declare only their presentation: `grouped-panel` for the cockpit popover, `grouped-context` for right-click menus, `primary-strip` for phase-primary buttons with grouped overflow, `next-step` for the issue header's next step plus an **Actions** menu (PAN-6327), `overflow-only` where only the grouped menu is shown, and pinned slots for declared registry actions or React controls. Action identity, availability, grouping, ordering, descriptions, confirmation, and invocation remain registry-owned.

The Backlog page's `BacklogRowContextMenu` (`components/backlog/BacklogRowContextMenu.tsx`) is a `grouped-context` surface scoped to one row: the page mounts a single `ContextMenuRoot` around the whole List table and one `useIssueActions` instance for whichever row was right-clicked, rather than one hook per row. The parity gate (`issue-actions-surface-parity.test.tsx`) covers it as the `backlog-row` surface, against the same per-state oracle as every other surface.

### A menu lists only what the operator can do right now (PAN-4198)

`getMenuActions(state)` is what a menu renders: the entries whose `placement` is
`'menu'` and whose `enabledWhen(state)` is true, in registry order. Nothing else
appears. There are no disabled rows with a reason, and no "N available now · M
gated" count — a row the operator cannot click and cannot interpret is noise, and
hiding it is what makes the ten-action ceiling mean anything.
PAN-4849's pipeline switch follows the same rule: `runOnDeft` (Run on Deft) is
listed only for an issue on Overdeck's pipeline that is not merged, done or
cancelled, and `backToOverdeck` (Back to Overdeck) only for an issue running on
Deft; the frontend learns "on Deft" from `GET /api/deft/issues`.

`placement` is the second half of that rule. An entry marked `'contextual'` stays
in the registry because a card or button invokes it by key, but no menu lists it:

| Key | Invoked from |
| --- | --- |
| `pause` | the agent-scope menu on a fleet card |
| `recoverAgent` | `IssueTopBand`, `AgentActivityCards` |
| `rebuildAndStart` | `UatEnvironmentPanel` |
| `createWorkspace` | `WorkspaceCard` |

The agent-scope menu (`agentScopeOnly`, used by `FleetAgentsView`) is the one
caller that ignores `placement`: it passes `ignorePlacement` because its own
`AGENT_SCOPE_ACTION_KEYS` allowlist has already decided what belongs, so Pause
and Recover still reach the fleet cards. It still shows only enabled entries.

**Five groups, in order:** `communicate` (Communicate), `lifecycle` (Actions),
`planAhead` (Plan ahead), `inspect` (Inspect), `danger` (Danger). `planAhead` has
Add to order book from the registry, and in the drawer and the issue tab also the
items of `PlanAheadItems` (PAN-8032). `recover` folded into `lifecycle` and
`navigation` into `inspect`. A group section renders only when it has a row.

**Primaries render once.** An enabled phase primary appears under **Next step**
and is left out of its own group and out of Danger. **Danger** stays a collapsed
disclosure and is absent entirely when nothing in it is enabled. While a pull
request of the issue is open and not ready to merge, it ends with **Force approve…** and **Force merge…**
(`ForceItems`, PAN-8036). Session
utilities (Open State Dir, View JSONL) sit behind a collapsed **Debug**
disclosure rather than an always-open "This session" section.

`src/dashboard/frontend/src/lib/__tests__/issueActions.menu-by-state.test.ts`
pins the exact key set for ten derived states and holds every one at or under
ten actions. It runs in CI, like every frontend test file that the exclusions list
does not name (see [TESTING.md](TESTING.md), "Frontend unit tests in CI").

### Retired keys (PAN-4198)

Twelve keys left `IssueActionKey`. Every one has a `RETIREMENT_AUDIT` row in
`issueActions.parity.test.tsx` naming a live successor, an existing file that
took the behavior over, or why it was dropped. **No server route or CLI verb was
removed** — `pan wipe`, `pan plan --auto`, `pan start --auto` and every retired
endpoint still work.

| Retired key | Successor or new home |
| --- | --- |
| `autoPlan` | `plan` — the plan window's choice "Plan it, then build it by itself" or "Plan it only. I look at the plan first" |
| `startSkipPlanning` | `plan` — the choice "Plan it, then build it by itself", which sends the server's `autoStart` |
| `restartFromPlan` | `restartAgent` — the dialog's fresh-session option |
| `completeWorkReset` | `restartAgent` — same |
| `resetSession` | `restartAgent` — same |
| `wipe` | `resetIssue`, which runs the same teardown |
| `inference` | `Stage/panes/DocsPane.tsx` (INFERENCE tab) |
| `discussions` | the issue view's Discussion tab |
| `transcripts` | the drawer conversation tab, `openIssue(id, 'conversation')` |
| `upload` | dropped — hard-disabled with no handler |
| `syncDiscussions` | dropped — automation-only |
| `copySettings` | dropped — automation-only |

`restartAgent` is a dialog, not a typed-confirm destructive action. It asks one
question: keep the agent's memory, or start a fresh session? Keep-memory posts
`/restart {graceful:true}` for a live agent and `/recover` for a stopped one;
fresh posts `/restart-fresh {spawn:true}`. All three go through
`submitDialogAction`'s endpoint override, so they share the 409-recovery flow.

"Open planning session" (key `watchPlanning`) navigates — it dispatches
`openIssue(issueId, 'conversation')` and posts nothing.

**What each state offers.** The authority is the fixture table in
`issueActions.menu-by-state.test.ts`; screenshots of three of these states in
both themes are under `docs/images/pan-4198/`.

| Derived state | Menu |
| --- | --- |
| backlog / parked | Plan and start…, Add to order book, Cancel issue |
| planning (a live plan pane) | Open planning session, Message agent, Stop agent, Reset to Todo, Cancel issue, Open in editor |
| planned | Accept plan, Start work, Update from main, Reset to Todo, Cancel issue, Open in editor, Add to order book, Show plan and tasks |
| working | Message agent, Finish work and start review, Stop agent, Restart agent…, Reset to Todo, Cancel issue, Open in editor, Show plan and tasks |
| in-review | Review again, Update from main, Reset to Todo, Cancel issue, Open in editor, Open pull request, Show plan and tasks |
| changes-requested | Review again, Resume, Restart agent…, Update from main, Reset to Todo, Cancel issue, Open in editor, Open pull request, Show plan and tasks |
| ready | Merge to main, Update from main, Reset to Todo, Cancel issue, Open in editor, Open pull request, Show plan and tasks |
| merged | Close out, Open in editor, Open pull request, Show plan and tasks |
| closed | Reopen, Delete workspace, Open in editor, Open pull request, Show plan and tasks |

Resume and Restart agent… are offered in `changes-requested` but not in
`in-review` or `ready`: once the code is out for review or approved, re-running
review is the next step, not restarting its author. Delete workspace needs a
closed tracker issue, because `cleanupWorkspaceForIssue` answers 409 otherwise —
a merged-but-open issue is closed out instead. The table above is the full
menu; the header strip's one *primary* action narrows further — a closed
issue's header strip offers only Reopen, never Plan and start…, Start work
or Close out, however stale the derived state or the tracker row (PAN-5310).

Registry actions may expose option submenus through `IssueActionView.submenu`. The `requestReview` action uses that contract for Full, Quick, and None review-mode selection. Choosing a mode requests review, and that mode applies to this review run only: it takes precedence over `roles.review.mode` for the run, and nothing saves it. Later runs, such as a deacon re-dispatch, `pan review request`, or the PR webhook, resolve the mode from config again. Primary-strip buttons render the options in a popover; grouped and context-menu surfaces render the same options as an expandable sub-list. Both presentations remain covered by the cross-surface parity gate below.

`resyncPipelineState` is the never-gated action backed by `pan review resync <id>` and `POST /api/review/:id/resync`. It re-emits the canonical review status without changing a verdict, so operators can repair stale action gating even when the stale state itself would disable other recovery paths.

`src/dashboard/frontend/src/lib/__tests__/issue-actions-surface-parity.test.tsx` is the cross-surface parity gate. It compares each rendered surface with an explicit registry-derived oracle, including legitimate rail and Zone B session actions and declared pinned controls, so a surface-local action, gating change, order drift, or missing extra fails the test.

The PAN-2499 inventory records action-renderer relocations separately from each visible shell's stable `home`, so `IssueActionMegaMenu`, `FeatureContextMenu`, and `DrawerActionBar` retain their protected sections while their shared renderer ownership is explicit. No Mintlify surface documents action menus as of the 2026-07-15 verification; that omission is deliberate, so this developer contract is the documentation owner.

## Protected issue-row action menu

`FeatureContextMenu (issue-row right-click)` is a protected rail inventory surface. `FeatureItem.tsx` renders it through the shared `GroupedIssueActionMenu`, which derives its semantic sections from the issue-action registry's `GROUP_ORDER`; changes must preserve its matching visible `data-section` marker and no-loss inventory entry.

Since PAN-4198 this menu shows only the enabled, menu-placed actions, so a
section is absent whenever nothing in it applies — an empty group, an empty
Danger disclosure and an empty Debug disclosure all render nothing. Assert on the
sections a given state actually produces, not on the full `GROUP_ORDER`.

## Recovery start contract

`StartAgentCta` derives availability from the shared issue actions and operator state:

- A startable issue starts through `requestIssueStart` ([Start](#start)), with the model and harness that were chosen.
- A stopped resumable session posts to `POST /api/agents/:agentId/resume`.
- A paused issue opens the recovery dialog (Unpause & start), which posts to `POST /api/agents` with `clearGates: true`.
- A troubled issue's Start is refused with a 409 whose hint names `pan untroubled <agent-id>`; there is no troubled recovery dialog, so the operator clears the gate from the CLI (or `pan start <id> --force`) before retrying.
- A running issue renders no start CTA. A failed start shows the message of [Start](#start); a failed resume stays as an inline error.

The server honors `clearGates` only for a trusted operator-origin request. It clears paused and troubled state through the same shared intervention doors used by the CLI, emits the corresponding intervention event, and refuses a gated spawn when the flag is absent. Do not clear agent state directly in a route or UI component.

## What Home says about an issue

`deriveSimpleIssue` (`src/dashboard/frontend/src/lib/simple/derive.ts`) turns the read model into a pipeline state, and `userFacingDisplay` (`lib/simple/userFacingState.ts`) turns that into a title, one sentence and at most one main button. Home (`pages/HomePage.tsx`, one page for everybody since PAN-8034) and the Board's Needs-you strip read it. The issue itself does not: its top band has its own sentence and button ([The top band](#the-top-band-pan-8026)).

The title is the word of `issueStateWords`, except for a start, which answers a press of the button. The first match wins: a question, a start that is open or failed, a stuck agent, a reason to hold the issue back, then the pipeline state.

| State | Title | Main button |
|---|---|---|
| Not started | Not started; In progress in Linear, when only the ticket says so | Plan and start…; Start work when it has a plan |
| Start sent or accepted | Getting ready | none |
| Start refused or failed | The start failed | Start again |
| Planning | Planning | none |
| Planned | Planned, not started | Start work |
| Working, with or without an agent | Building | none |
| Question or permission prompt | the word of its state, or Needs you | Answer |
| Stuck | the word of its state | Recover agent |
| Checking | In review; Approved, 2 tests left | none |
| Changes requested | Changes requested | Tell the agent to fix them |
| Ready to merge | Approved, waits for the merge | Merge to main |
| Merged, closed | Merged and what happens next, or Closed | See what changed |
| Parked | Parked | Start anyway; Plan and start… without a plan (each asks once) |
| Vetoed, epic | Not started; Planned, not started when it has a plan; Parked | none; the sentence says why |

- A button that needs an agent (Recover agent, Tell the agent to fix them) is absent when there is none; the sentence then says that no agent is there.
- Not ready, not released, an objection and a busy zone limit only automatic pickup, so Start stays.
- The buttons have one name everywhere: "Recover agent" and "Tell the agent to fix them" come from `RECOVER_LABEL` and `FIX_FINDINGS_LABEL` in `lib/simple/strings.ts`, on Home, in the strip and at the top of the drawer.
- "Show agents and cost" adds two cells to the rows of Home and changes no row, word or button.
- While Home reads, its rows [keep their places](#rows-keep-their-places-while-a-page-reads-pan-8285).

Change the table and `lib/__tests__/simple-derive.test.ts` together. `tests/pan-8033-issue-address.spec.ts` walks the functions of an issue from its address, and `tests/pan-8025-start-and-merge.spec.ts` checks the outcomes of a start and a merge in every place.

### When the plan counts as ready

The card "Planned, not started" with **Start work** shows only when no work agent exists: no live `work` pane, and the pipeline is not in review, ready, merged, done or canceled (`hasWorkAgent`). One of these must hold as well:

- The derived state is `planned`. The server decides that, also for a plan that is only on the feature branch (PAN-8011).
- The issue has a plan, and its planner stays idle at its prompt without a question (`isPlanReadyToStart`).

The derivation does not correct the state itself. An issue that derives as `working` without a live agent was started, so Home says "Building" and that no agent works on it now. With a finished plan the button is **Start work**.

Once a work agent exists, a planner that stays idle after finalize is neither a plan-ready signal nor a question. A live `work` pane also outranks a derived state that is missing or still `planned` (`simplePipelineState`), so Home shows the work as running.

## Start and merge an issue

### Start

Every button that starts or plans an issue goes through `lib/issueStart.ts`, so each says the same about the same answer of the server (PAN-8025). It covers both Home lists, the drawer, the issue tab, the Actions menu, the Board, the Needs-you rows, the activity feed, the backlog, the Start an issue dialog and the Flywheel's cards. Resume, Restart and Recover, which continue something that ran before, keep their own way.

`requestIssueStart(deps, issueId, { model?, harness? })` is what a button calls. It reads the issue at the press and decides in this order:

1. The issue is an epic (label `epic` or an `[EPIC]` title, `isEpicIssue` in `lib/epicIssue.ts`): nothing starts, and a toast says why.
2. A start of the issue already runs: nothing happens.
3. The issue has a plan, or its derived state is `planned`, and the last failure was not "no plan": it reads what holds the issue back, asks when there is something to ask (below), and starts work (`POST /api/agents`).
4. The last start in this tab was a planning that failed: it sends the same plan request again.
5. Otherwise it opens the plan window.

Steps 4 and 5 read nothing. They ask once first when the page knows that the issue is parked, ruled out or objected to. Buttons that open the plan window directly do not ask, because planning starts no work.

**The question before a start** (PAN-8032, PAN-8078). `askBeforeStart` reads `GET /api/backlog/issue-state` and asks through `askStartWait` (`lib/startWaitStore.ts`). `StartWaitDialogHost` in `main.tsx` shows one dialog with everything that there is to say, in this order:

1. One sentence for each reason: parked, ruled out, objected to. A reason counts when the row, the derived state or the read says so.
2. Each blocker with its title and state (`constraint`), or "Overdeck could not check what this issue waits for." The latter shows when the request failed, its body is not valid, it had no answer after 3 seconds, or the server says `constraintUnread: true`.

Its buttons:

- **Start anyway** starts the work as usual. A parked, ruled out or objected issue keeps its mark.
- **Try again** is there only when the wait could not be checked. It cancels a read that still hangs and reads again with the same limit. Then it behaves like a new press: it starts a free issue at once, asks about what it found, or says again that it could not check.
- **Start when that has landed** writes `ready` and `released`, and starts no agent: the Flywheel starts a released issue in its turn, which is after its blocker. The message says so, and also when the Flywheel does not run. The outcome is `waits`. It is offered only with a `constraint`, and not for a parked, ruled out or objected issue, because a release alone starts none of them.
- **Cancel** or Escape sends nothing.

The button says "Starting…" from the press on, also during the read and the question (`useStartPending`); Cancel gives it back. There is no question when nothing holds the issue back. **Rebuild & start** in the Stack part sends its own request, and asks the same question first. Resume, Restart and Recover go on with something and do not ask. A second question answers the first one with Cancel. `runIssueStart` never asks, so **Start again** and the plan window do not ask twice.

`runIssueStart(deps, issueId, request)` sends exactly one request, `{ step: 'work' }` or `{ step: 'plan', auto, autoStart }`. The plan window and **Start again** use it. A start is a mutation under `['start-issue', <ID>]`, run without a hook, so its pending state and its failure outlive the button and never show on another issue. `useStartIssue(issueId)` reads them for a component.

What a person sees is one toast per issue (`start-<ID>`), in which each state replaces the one before:

| Answer of the server | What it shows |
|---|---|
| accepted | `Started <ID>. An agent is on it.`, or that the agent begins when its containers are ready |
| planning accepted | `Planning <ID>.` and what follows: work by itself, a question before work, or questions about the plan |
| 409 with `requiresAcknowledgement` | the question `Start <ID> anyway?` with the warnings. **Start anyway** sends the request once more with `guardrailAcknowledged` |
| 409 `AGENT_START_IN_FLIGHT` | `<ID> is already starting or running.` |
| 409 for a paused agent or a session that can go on | the recovery dialog, which gets the request so that it can send it again |
| "No workspace xBRIEF found" | the plan window |
| Codex sign-in expired, any other refusal, or no answer | `<ID> did not start: <reason>` with the next step and **Start again**. It stays until it is closed. |

The reason and the next step come from `lib/simple/startProblem.ts`. For a text it does not know, the server's own text and its `hint` show. Home, the drawer and the issue tab also keep the failure as a line, which survives a reload. In the drawer and the issue tab, `IssueStartProblem` shows it under the title. These two also offer the raw text as **Read the report** (`components/simple/StartReport.tsx`), which is why the next step of an unknown reason names the issue's page.

**The plan window** is mounted once, by `PlanDialogHost` in `main.tsx`, and opened with `openIssuePlanDialog(issueId)` (`lib/planDialogStore.ts`). Its three choices send `auto: true, autoStart: true`, then `auto: true, autoStart: false`, then `auto: false`. The first two close the window; the toast goes on. Escape closes the question and leaves the drawer behind it open. While a planner runs in the window, Escape puts the window aside, as a click beside it does, and the planner goes on.

When planning is finished (PAN-8473), the window says so: the badge reads **Planning finished** (**Finished** in the small bar), a line above the footer says that the plan is saved with the issue, both **Stop** buttons are gone and **Close** stands beside **Done**. It does not close, and it stops and completes nothing by itself. When the planner is gone, the steps of the plan show in place of the terminal. `finished` in `GET /api/planning/:issueId/status` comes from `plannerHasHandedOff` (`src/lib/planning/planner-handoff.ts`): a `planning.finalized` journal entry, or a work agent, after this planner's current launch. It does not come from the plan's status, which reads `approved` before the handover and on a replan.

Every other surface takes its actions from `useIssueActions`. There, the derived state `planned` counts as having a plan and tasks, so the menu, the header, the drawer, the tree and the Stage offer **Start work** and not **Plan and start…**, also before a workspace exists. An epic is the exception (PAN-8078): its children are started, not the epic itself, so no place offers **Start work**, **Plan and start…** or **Rebuild & start** on it. An epic that only the read of `askBeforeStart` knows is refused there, with the same toast. **Plan again…** in Plan ahead stays. The new workspace checks out the feature branch that holds the plan (`createWorktree`).

`POST /api/agents` refuses an issue without a plan (422 "No workspace xBRIEF found") before it creates a workspace.

### Merge

`lib/issueMerge.ts` holds the one merge question (PAN-8025). `useMergeIssue(issueId)` serves both Home lists, Work, Merge, the left column, the Board, the drawer and the Actions menu. It asks `Merge <ID> to main?` and sends `POST /api/issues/:id/merge` only after **Merge to main**. When the issue has more than one pull request, the question names each. One toast per issue then says that the merge has started, or `<ID> was not merged` with the server's reason.

A question that merges, approves, rebuilds a batch or ships a version opens with the focus on **Cancel** (`focusCancel` of `useConfirm`), and `DialogProvider` ignores the repeat of a held Enter in every question (PAN-8036).

Merges that say something else keep their own question: a train car, merge alone, a batch, a strike with its Retry, force merge and an edit workspace. A merge by the Flywheel, auto-merge or the merge train asks nothing.

### The start record

A failed start leaves no trace in git, the tracker or a pane, and it can happen without a workspace. So the server records it in the event store as `issue.start`, with `{ issueId, step: 'plan' | 'work', phase: 'accepted' | 'ended' | 'failed', reason? }`. The event never leaves the server.

`src/dashboard/server/services/issue-start.ts` keeps the newest record of each issue and adds `start: { phase: 'preparing' | 'failed', step, at, reason? }` to its `DerivedIssueState`, so every tab sees it, also after a reload:

- `accepted` gives `preparing`, `failed` gives `failed`, and `ended` removes the field.
- A start that was open when the dashboard restarted gives `failed` with "Overdeck restarted during the start.", unless its agent came up.
- A failure disappears when an agent of the issue starts or resumes later without a failure, also from the command line.
- The field shows only for the states backlog, parked, planned and working.
- An answer of 400 or above from `POST /api/agents` is recorded as `failed`. A 409 is not: it asks the person who clicked something, or says that a start already runs. A refusal of `start-planning` shows only in the tab that asked.

A start that was accepted runs to its end when the browser that asked for it reloads or leaves. `lib/simple/startProblem.ts` turns the raw reason into a plain sentence and a next step; the raw text stays behind **Read the report**.

## Rows keep their places while a page reads (PAN-8285)

The sources of a page answer one after another, and each can put an issue into another group. So that no answer moves
a row under the pointer, Home, Backlog and Project Home hold their rows until everything is read. `lib/listPlaces.ts`
keeps the places, `lib/useListHold.ts` says how long they are held, and `shared/ListChanges.tsx` is the button. The
issue table uses them through `CommandDeck/useHeldLanes.ts`, Home through `components/home/useHomePlaces.tsx`. **A new
list with groups uses the same module.**

- **The places.** While a page reads, a row stands where this browser last showed it. On a first visit the first places
  that were drawn are kept, and what is known later joins only below all other rows. The browser keeps the places of the
  8 lists it used last in `localStorage['overdeck.list-places']`, and writes them when everything is read. Rows that
  wrap have their height there too, for a window of the same width within 20 px.
- **No row is empty (PAN-8573).** A place also remembers the title of its issue and the headline of its state, never
  more of the status and no time, because the list would be written again on every draw. A held row takes its title from
  its entry, else from the ranking, else from the live issue states, else from the memory; a title that is only the ID
  counts as none. Its word comes from the entry, else from the derived state (`issueStateWords`), else from the memory.
  Without any title the row says its ID and "Reading…". A memory from before PAN-8573 has the places alone.
- **A kept row** has neither an entry nor a derived state, so nothing live says yet what the issue is. It is dimmed
  (`data-kept`, with `--muted-foreground` and not with `opacity`, for the contrast), its tooltip is "As this browser last
  showed it", and it offers nothing but to open its issue: no button, no ⋯ and no row menu. A derived state of the
  browser's snapshot cache is enough for a full row.
- **The step.** The true groups show in one step, when everything is read and nobody is about to click: no mouse moved
  over the list in the last 60 s, and no element in it has the focus of the keyboard. A source that is silent for 10 s
  is not waited for. What the person asks for (the button, a filter, a sort, a press on a count) ends the hold at once.
  After the step the list is live, and news moves a row as before.
- **"3 changes · Show"** floats at the bottom of the list and takes no room. While the page reads, it counts what is known
  and drawn nowhere; after that, also each row that is not in its own group. At 0 it is not there.
- **What a held row says.** Its true word, never that of the group it stands in, and no button of that group. An issue
  that runs already has no **Start** in the backlog, and Home offers only **Open**.
- **The places of Home** do the same. A place whose key is no issue, a paused agent or a card of "Needs you" such as a
  decision, remembers its title and its issue too (`says` of `homeGroups`), but never the text of a question, also where
  that text is the title of the card. Such a place says "Reading…" alone. A kept row of Home offers **Open** when it has
  an issue, else nothing, and ↓ and ↑ pass it, so no key answers a question that may be answered already. The line about a waiting
  question takes its room. A place of a line that is no row, such as "Nothing needs you", stays empty.
- **The counts** come from what is drawn, so no issue counts twice, and leave kept rows out, so no number comes from the
  memory. "–" means that a group has only kept rows: they stood there, and nobody knows yet whether they still do. A
  kept row that is in no group when everything is read was visible, so it is one of the "changes"; a place that said
  only "Reading…" is not.
- **A known question is never hidden.** As soon as what needs the person is read, "Needs you" of Home says its true
  number, in the section and in the status line, and the other groups leave out those issues. What has no place yet is
  one line in the empty room, or over the subtitle when there is none: "2 questions wait for you · Show"
  (`needsYou/WaitingLine.tsx`). A press does the same as the button. The empty panel of Project Home has it too.
- **The line of the merge train** stands between the lanes and the backlog of Project Home, so the page waits for its
  read as well, and its place and height are remembered (`below` of `useHeldLanes`).
- **What is being read.** Use `liveSnapshot` of `lib/connectionState.ts`: `bootstrapComplete` is also true for the states
  of the browser's cache.
- **What still moves rows:** a notice above the page, the set-up card and the memory alert of Home, the line about
  tickets that are being read, and a stored column sort whose values arrive.

`tests/pan-8285-home-rows-stay.spec.ts` and `tests/pan-8285-backlog-rows-stay.spec.ts` let each answer come last and
compare the tops of all rows, at most 0.5 px. `tests/pan-8573-rows-filled.spec.ts` reads what the rows say before the
answers come. Pictures: `docs/screenshots/pan-8285/` and `docs/screenshots/pan-8573/`.

## Backlog: one head, three parts (PAN-8038)

Order books are a part of Backlog. The three parts share one head, `components/backlog/page/BacklogHead.tsx`: the
title "Backlog", the parts, then what belongs to the open part. The title and the parts stand at the same place on
each.

| Part | Address | Page |
| --- | --- | --- |
| What starts next | `/backlog` | `BacklogSequencerPage.tsx` |
| Forecast | `/backlog?view=forecast` | the same page |
| Order books | `/backlog/orders` | `OrderBookPage.tsx` |

- **What a change of part carries.** `openBacklogPart` (`components/backlog/backlogMapAddress.ts`) adds a history
  entry with `project` and nothing else: `all`, `book` and `map` belong to one part. From All projects the project of
  the open book is carried. Each part keeps its own project choice, and only Order books shows all projects. A press on
  the open part does nothing, except List over the full map, which it closes. The head names its own part, because the
  address under an open issue drawer can be the issue's. The left menu's **Backlog** asks the head that is on the page
  (`openBacklogFromMenu`), so it takes the same project as the head's buttons.
- **The focus.** Order books is another page than the other two parts, so the pressed button is gone after a change to
  or from it. A press on a head button marks the part, and its button takes the focus when the head of that part shows.
  A load and Back mark nothing.
- **The old address.** `normalizeCurrentRoute` rewrites `/orders` in place, with its whole query and hash. The links to
  a book (`orderBooksHref`, `components/orders/projectScope.ts`) are plain links that load the page, which reads its
  address only when it opens.
- **The left menu** has one entry **Backlog**, marked in all three parts. Order books reads neither the forecast nor the
  state of the sequencer.
- **Touch.** Where a finger can touch (`any-pointer: coarse`; a laptop with a touch screen reports `hover: hover` and
  still sends taps), no action of a row lies on its title. One button "⋯" opens a menu with the same actions, because
  a tap sends the hover first and the click of the same tap would hit a button drawn over the title (#7133).
- **The issues in Order books** are links to the drawer in the rows of a book, in Add issues and in the box of problems.
  An ID in a problem of the whole book is the ID of the book and stays text; the IDs in **Choose homes** stay text,
  because a dialog covers the drawer.
- **Membership.** A write marks the reads of the other views as old (`useOrderBooks.ts`), so no view shows the old
  membership (#5919).
