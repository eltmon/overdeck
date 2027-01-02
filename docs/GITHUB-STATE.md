# Network calls and the GitHub state

Overdeck asks GitHub rarely, never in bursts, and not at all while it cannot be reached (PAN-7396, on the store of PAN-6698). Two parts do that:

- **The door** (`src/lib/network/`): every request to a forge or tracker passes it. It decides whether the request may go out now.
- **The GitHub state** (`src/lib/github-state/`): one reader in the primary dashboard keeps what GitHub says about every tracked repository. Listings, waits and patrols read that instead of asking GitHub themselves.

## The door

`networkCall({ host, lane, signal }, run)` wraps exactly one HTTP request or one child process. The GitHub doors (`runGh`, `githubRest`, the App fetch, Octokit, GraphQL) call it through `src/lib/github-quota/github-door.ts`.

### Lanes

| Lane | For | In low-data mode | While the host is not reachable |
|---|---|---|---|
| `foreground` | the operator waits for it, or it guards an action (merge, review, close-out), and every write | sent | tried, because a stale "offline" must not block a person |
| `pulse` | the few reads that keep the state current | sent | held back until the next probe |
| `background` | everything else; after a start it waits, see [Before the first answer](#before-the-first-answer) | refused | refused |

The lane comes from the call, else from the nearest `withNetworkLane`, else from the GitHub caller (`laneForGitHubCaller`), else it is `background`. In the CLI everything is `foreground`. Wrap a route that answers a page the operator opened in `withDeliberateLane(…)`, and make sure that page does not ask on a timer.

A call that was not sent throws `NetworkPausedError` with `reason` (`offline`, `low-data`, `busy`, `budget`, or `not-yet` while it is not known what changed since the start) and `until`. That is never a statement about the thing asked for. `isNoAnswer(error)` (`src/lib/github-quota/no-answer.ts`) is the one test for "GitHub did not answer". Such a call must not be tried again through another program.

### Slots

At most 4 requests run at once per host and process, 2 of them for work nobody waits for. In low-data mode it is 2 and 1. Foreground calls go first. A call that finds no slot within 30 seconds (foreground) or 60 seconds is given up as `busy`.

In the primary dashboard the slots of `api.github.com` are its two connections (below), in low-data mode too. A `gh` process takes one of the four slots above instead, because it opens a connection of its own.

### One connection to GitHub

The primary dashboard server sends its own requests, those of its Deacon and verification workers, and the reads of agents over one connection (PAN-7439, `src/lib/github-quota/connection.ts`). A second one opens only while a live read or a write would otherwise wait. So at most two are open at once.

- **It is kept alive for 25 seconds,** because GitHub closes a quiet connection after 30. A start of 5 minutes therefore opens more than two, one after the other; the start report counts all of them. The goal is one at a time, opened anew only when it is needed (PAN-7755).
- **Nothing keeps it open longer.** Measured on 2026-12-28: `api.github.com` closes a connection 30.1 to 30.3 seconds after its last request, over HTTP/1.1 and HTTP/2, with and without pings. A new one costs about 0.12 seconds, and a request that only keeps it open would cost more places than it saves.
- **Whether `gh` is signed in needs none.** `isGhTokenGood()` (`user-token.ts`) says yes while `gh` has a token that GitHub did not answer with 401. Every other answer, a new check that a person asks for, and `pan doctor` come from `gh auth status`, which opens a connection of its own.
- **Reads of `gh` run in the process.** After `answerGhApiReadsInProcess()`, `runGh` answers `gh api` reads and `gh pr|issue|run|repo view|list --json` itself (`gh-api-fetch.ts`, `gh-json-read.ts`) and starts no `gh`. Give it `pick` instead of `--jq`: a `--jq` filter always starts `gh`. A write still runs `gh`, over a connection of its own.
- **Waiting:** a live read waits up to 60 seconds for its turn, a write as long as it takes. Work nobody waits for never uses the second connection.
- **Nothing is sent again.** A connection that is lost after sending is an error of the call.

### The local door

The server listens on `~/.overdeck/sockets/github.sock`, mode 0600 (`src/dashboard/server/github-socket.ts`). A peer dashboard binds nothing, and neither does a home whose path makes the socket's longer than 100 bytes. Every asker then asks GitHub itself.

**The Deacon and the verification workers** send all their requests there (`local-door-client.ts`). They bring their own token, ask their own budget and write their own ledger line; the server only gives the request its turn. A write that gets no turn in time was not sent, and its caller hears so. Its answer says how many requests and connections that cost.

| What happened | What the asker sees |
|---|---|
| GitHub answered | that answer, errors included |
| The server did not send it: no turn within half of the asker's time limit (20 seconds at most), an outage, low data | `NetworkPausedError`, so its breaker stays closed |
| It was sent and no answer came | a lost connection, as from `fetch` |
| Nobody listens there | it asks GitHub itself, a write too |
| The server ended meanwhile, or is an older build | a read goes to GitHub directly; a write fails, because it may have arrived |

The Deacon also takes the server's looks at pull requests from there (`askServerForLooks`), so one that changed is read once for both. `decisionRead` and `fresh: true` never use a shared look.

**Agents' reads.** The `gh` shim lets the real `gh` ask the server (`launcher-gh-local-door.ts`, `github-socket-agents.ts`), so output, `--jq` and exit codes are those of `gh`. [Agent isolation](AGENT-ISOLATION.md#agents-reads-go-through-the-server-pan-7439) lists which calls. The server asks with the login of the `gh` user. The rule for **kept answers**:

- Equal reads that are under way become one request. Equal means the same method, path, body and `Accept`.
- An answer with status 200 is kept for 30 seconds, at most 200 answers of 1 MB each. The agent sees its age on stderr: `Overdeck: GitHub answered this 12 s ago.`
- It is never given after the GitHub state heard of a change of its repository. A read that names no repository ends with a change of any. In a repository that Overdeck does not track, only the 30 seconds count.
- An agent that wrote or pushed in the last 15 minutes always gets an answer of its own.
- What `gh` asks to learn which fields GitHub has is kept for a day.

The server refuses everything but GET, HEAD and a GraphQL read, so an agent's write never passes it. When it refuses or fails, the shim runs `gh` once more without it, and nothing of the first try is shown.

### The breaker

One breaker per host and process (`breaker.ts`). After 3 connection failures in a row the host counts as not reachable. Then one call at a time goes out as a probe, after 15 seconds, then twice as long after each failure, at most 90 seconds, each ±20 %. Any answer closes the breaker, an HTTP error too. A quota refusal is an answer.

### When GitHub asks for a pause (PAN-7625)

GitHub refuses requests that come too fast (its "secondary" limit). The first refusal writes a pause for that identity, counter and family of requests to `~/.overdeck/github-quota/pause.json`, so every process knows it. In such a pause the **kind** of a call decides, not the name of its caller (`src/lib/github-quota/burst-pause.ts`):

| Call | In the pause |
|---|---|
| A look that nobody waits for: a read in the lane `pulse` or `background`, not asked for, and not part of a piece of work | Not sent, `GitHubQuotaPausedError`. It comes at its next turn. |
| Every other call: a write, what a person or an agent asked for, a read of a merge, a review or a close-out | Waits, once and at most 60 seconds, and is then sent |

- **Where:** in the door (`gitHubNetworkCall`), before the call takes a turn and before its time limit starts. A new door passes `limit`. Only the outermost call waits: put `limit` on `withGitHubTimeout` when a request inside it is metered by itself.
- **How long:** until the time that GitHub named. If that is more than 60 seconds away, nothing is sent, and the error says until when. When GitHub named no time, Overdeck guesses 1 to 15 minutes for looks; other calls go on one minute after the last refusal, and never before an end that GitHub named. More than one pause can apply: the one that holds the call the longest counts.
- **Another host:** a `gh` call to a GitHub Enterprise server (`--hostname`, a repository or link with its host, `GH_HOST`) takes no part in this. It neither waits for a pause of github.com nor causes one (PAN-7636).
- **After the pause** the calls start 250 ms apart.
- **The call that was refused** is sent once more, because a refused request changed nothing. A `gh` program that writes and sent more than one request is not run again.
- **A merge** does not wait itself (`inPause: 'stop'`). The loop reads the pull request again, that read waits, and then the merge is sent.
- **What could not wait** is tried again by the ways that exist: a merge as in [Merge workflow](MERGE-WORKFLOW.md), a review verdict from its saved copy. Both know the reason by the words "rate limit" in the message, so keep them.
- **Writes** of one process start one second apart (`write-turn.ts`). What a person asked for goes first.
- **Buttons** say "GitHub asked for a pause until 14:03" while they are busy (`useBusyText`).

The hourly limit ("primary") works as before: the callers in `NON_ESSENTIAL_GITHUB_CALLERS` stop until it is there again, all others go on. What agents write with their own `gh` does not pass the door, so none of this applies to it.

## The budget

The dashboard server and its Deacon share one budget for `api.github.com` (`src/lib/github-quota/budget.ts`, PAN-7438). **It acts since PAN-7499**: a look over the limit is not sent, and its caller is told when to come back. There is no config key and no environment variable for it.

A **request** is one HTTP attempt: each page, retry, redirect and token request counts. A **connection** is one connection opened to GitHub. `wire-count.ts` counts Node's `fetch` at the two undici channels, and `runGh` reads the requests of a `gh` process from its own trace (`GH_DEBUG=1`), which it removes from stderr before anything else reads that. A `gh` without a trace counts as one request, marked as estimated.

The door sorts each call; the first match wins:

| Class | When | Refused over the budget? | Takes a place? |
|---|---|---|---|
| `deliberate` | an operator's action (`withDeliberateLane`, for 10 minutes), a page that a person [opens](#a-page-that-a-person-opens), what an agent or a `pan` command asks a route of `github-state.ts` for (`asAsked`), except what the reader sends for it, the last check before a conversation is told that the checks it watches passed, or the caller is `agent` or `cli` | never | no, counted beside the others. The gather of a project counts only when a person opened or refreshed it (`project-opened`, `operator-refresh`): the one after a merge or a review request that a person sent is a look (PAN-7755) |
| `write` | it changes something | never: the decision is already taken | no |
| `work` | it is a read of a piece of work, see [Work and its ceilings](#work-and-its-ceilings) | never | no |
| `pulse` | lane `pulse` | when no place is left | yes |
| `background` | everything else, also a live read that names no work | when only the places of the pulse are left | yes |

The last two are **looks**: nobody asked for them, and no piece of work needs them. Only they are limited, because Overdeck chooses how often it looks, and not how much work there is (PAN-7520).

- **The start**, the first 5 minutes of the server's process: 20 places. One is kept for the pulse for each minute that is still to come, 5 in the first and 1 in the last (PAN-7648). A background look that finds only those is told a time that holds: the next full minute, when the pulse of this one was already made and the others need fewer places than there are, and else 15 seconds after the start.
- **Afterwards**: places come back at 12 a minute, and at most 12 are held. One of them is for the pulse alone. What the start did not use is there at 5:00, at most 12, as an advance on minute six: for each, the next place comes back 5 seconds later. So minute six has at most 12 looks. A later minute can have up to 24 after a quiet time: the 12 that are held, and the 12 that come back in it.

A look takes one place when it goes out, more when it sent several requests, and gives it back when it sent none. A call inside another one is part of it. A refused call takes no place, and gets `NetworkPausedError` with reason `budget`.

**Who is refused comes back in time (PAN-7668).**

- **Each caller is told a time of its own.** One place comes back at a time, so the next caller is told the next place. After the start the first place is for the pulse, which may have waited too.
- **The caller asks once more at that time,** up to 5 seconds later (`second-try.ts`), and shows what it knew last until then: the review threads, the looks at pull requests (the Deacon hears the time from the server), the CI of main, the pipeline lists and the lookup of tickets. After a second refusal it waits for its next turn. Only what was never there since the start, the pipeline lists and the CI of main of a project, is asked for at each time that a refusal names, until it is there (`untilThere`, PAN-7499). A new background caller that keeps its own rhythm after a refusal should use `askOnceMore` too.
- **The first checks of many commits** stay one question for all of them.
- **The page of a person** never shares the refused read of a tab. It asks itself: the board of the merge train, the review threads, and the statistics of the Flywheel.
- **The look at a pull request that GitHub calls approved is never refused,** because the automatic merge schedules itself by it (`mergeMayWait` in `pr-facts-preview.ts`). Where no review is required GitHub calls none approved. There the message of the approval says it: a review, or with a single account the comment with Overdeck's verdict, for this commit and by somebody who may approve. When that message is lost, the look can wait like any other: until about 5 and a half minutes after the start at most, and later for some seconds.
- **What is shown meanwhile has its age.** While the number of open review threads is held back, the card of the project in the merge train says how old it is and when Overdeck asks again. No merge reads that number.
- **An approval is never refused.** Its message still proves nothing, because anybody can approve in a public repository. A submitted approval of the head commit by an owner, a member, a collaborator or Overdeck's own App makes the next pulse of the repository one that the limit lets through, at most 60 seconds away, 2 minutes in low-data mode. A person who waits for the review (`pan pr wait`) has it at once. An approval by anybody else is an event like any other. GitHub's own decision counts, and the merge reads it live.

**Every look says who asked (PAN-7747).** The limit is decided by the ledger, so a line whose `at` has only general names, such as `askGitHub` or `ask<read`, is of no use: five functions are called `askGitHub`. The chain of names ends at a timer, at a question that several share, and where somebody else starts a program. There `rememberCallers` or `withCallersOf` (`src/lib/call-site.ts`) carries it across. `github-start-open-tabs.test.ts` fails for a look without a name of its own (`namesAsker`).

**"There is none" is an answer too (PAN-7747).** What GitHub said about the pull request of an open ticket page is kept over a restart, also that there is none, and stands until the ticket changes (`issue-mr-url.ts`). A pull request that is opened shows in the local state without a question.

`github-start-open-tabs.test.ts` holds this with a start that has only 13 places.

**What was refused is not failed (PAN-7499).** A project whose pipeline lists the limit refused stays `waiting`, with `nextTryAt` beside it, and its page says "Waiting for GitHub, next try in 40 seconds" and shows what is known meanwhile. When the lists arrive, the project is gathered at once (`setFirstListsListener`), and then its CI runs of main are read (`setFirstScanListener`). `failed` is only what really failed.

**A long read goes on where it stopped (PAN-7499).** The pipeline lists of a repository with many open tickets come 100 at a time, and each page is a look. A read that the limit cut off goes on at its page the next time (`cutOff` in `pipeline-membership-question.ts`), and asks at its end for what changed meanwhile. From page one again it would never end: that was so from about 500 open tickets.

**A home that knows nothing** has no exception. Only what a new user does not see yet waits there until the first pipeline lists are kept, for 5 minutes at most: the patrol that closes issues out, and whether GitHub's events arrive for a repository (`first-start.ts`). A home with `kept-membership.json` is never held, however old that file is, and neither is what a person opens or a promised merge needs. `github-start-new-user.test.ts` measures each part of a project by name, and `github-start-open-project.test.ts` those of a project that a page shows. **Every look of a new user must be in `START_CAUSES` and name the part of a project that it brings, so a new part turns the test red until it has its place in the first start.**

| Home | What is there when |
|---|---|
| 1 to 3 projects | tickets, pull requests with their checks, main and the pipeline lists within 5 seconds. The CI runs of main after 2 minutes with one project, else after about 5 and a half |
| 11 projects, no page open | pull requests and main at once, the tickets of 2 projects at once and of the others within 7 and a half minutes, everything within 12 |
| 11 or 100 projects, a page shows the last one from second 3 | of that project the tickets at second 4, the pipeline lists at 5 and the CI runs of main at 121, before those of any project of the rest |
| 11 projects, a person opens the last one at second 10 | of that project everything by second 12 |
| 1 project with 3,000 tickets | nearly half of the tickets at once, the newest open ones among them, all within 7 minutes. The pipeline lists after about 10 |

**The open project comes first (PAN-7682).** A project or a list of tickets that was never read in this home is **cold**. Cold ones are read in this order: `open` (a page shows it), `work` (work goes on in it), `rest` (all others, in turn). The rules are in `room-for-rest.ts`, for the ticket poller (`ticket-turns.ts`) and for the details (`details-plan.ts`):

- **The rest waits for room.** One of them begins only while at least 8 places are free: 2 for its list and 6 for a project that opens next. While repositories wait for their first turn it is 10, because a project that opens then also asks for its pull requests (PAN-7683). After 5 minutes without a turn one goes anyway. A project of the rest takes about 5 looks and 12 places come back in a minute, so 100 projects need about 45 minutes. That is worked out, not measured.
- **A few do not wait.** With at most 3 cold ones there is room for all. Those that sleep or that GitHub does not list do not count. Without a budget, as in a peer dashboard, nobody waits.
- **A turn is short.** A list of the rest stops after its second piece when there is no room, and goes on there at its next turn. It is read in the lane `background`, so in low-data mode it waits until the mode ends or somebody opens the project.
- **Opening reads everything at once:** the tickets (`IssueDataService.readCold`), the pipeline lists and the CI runs of main, also while other projects are gathered. When a person did it, all of it is `deliberate`. When a page only showed the project, its reads are looks, and its CI runs come after its first gather: in the first minute 5 places can be free, its tickets and lists take 4, and its CI runs want 3.
- **A list that waits causes no polls.** The poller looks for room every 10 seconds, and a look for room sends nothing.
- **A list that is not complete is not ranked.** No sequencer pass runs on it ([BACKLOG-SEQUENCING.md](BACKLOG-SEQUENCING.md)).

Each piece of 100 tickets is one look. A read from the beginning goes from the oldest change to the newest, because then it can stop and go on without leaving a ticket out. So after its first full piece one piece with the 100 open tickets that changed last comes in between, and one question for how many there are (PAN-7690). A list of up to 100 needs neither. GitHub counts pull requests in it, so a repository with 65 tickets and 65 pull requests is a longer one.

**No list looks complete that is not.** `GitHubIssueLists.beingRead` names the repositories whose list was never read or was cut off, with how many tickets are there and how many there are. A server error does not take a repository off it, because the list still comes; only an answer that it cannot be listed does (403, 404, 410, 451), until a piece is read again. A complete list that a person has read again is not on it. The read model hands it on as `ticketsBeingRead` in the snapshot and with the event `issues.read_progress`. Every place of the dashboard that lists, counts or searches tickets shows it with `TicketsBeingRead`, and wraps a text such as "No issues found" in `NoTickets` (both in `components/tickets-being-read/`). A new place has to do the same.

The delivery timeline of a past merge can need many reads, and nobody waits for it. So each of them waits until more than 6 places are free, at most 5 minutes (`whenRoom` in `delivery-timeline-github.ts`, PAN-7573).

The server owns the budget, because it outlives its Deacon. The Deacon asks over IPC (`budget-link.ts`). A look waits up to 5 seconds for the answer and is refused without one. Everything else goes without waiting. An agent's read that the server sends counts as `deliberate`: the discussion of a pull request, its state and its waits, and those of CI. It keeps its lane, so it goes out no sooner. For a tracked repository the reader sends it, and sends the same without anybody asking. So there a wait protects and does not rename (`asWaitedFor`, PAN-7570): such a request takes a place like any look, and only when none is left it goes out all the same, counted as `deliberate` and not as refused. A start therefore has the same looks with and without a waiting agent. This holds for all that a running wait needs: its reads, their retries, the pulses of that repository (`holdAsked`, PAN-7557) and the full list that a first answer needs. The issue lists that everybody shares follow the same rule (`pipeline-membership-batch.ts`). The local state is the exception, because only the Deacon asks for it (PAN-7552). A peer dashboard, a `pan` command, a verification worker and a `gh` that asks GitHub itself have no budget.

The log gets one line for the first refusal of each caller, then one line a minute: `[github-budget] minute 2: refused close-out 3, pr-facts 1`.

A live read (lane `foreground`) or a write that names no work is named once for each place in the code: `[github-budget] a live read without an event: …`. The budget takes that read for a look and can refuse it, so give it its event.

Work can join a read that a look started (`getPrFacts`). When the budget refuses the look, work asks once more itself.

**How long a look was missing (PAN-7648, `look-periods.ts`).** The start, and each hour after it, has four numbers:

| Number | Meaning |
|---|---|
| `wanted` | requests of looks that Overdeck wanted to make. Trying again is the same look |
| `made` | those that had a place |
| `refused` | looks that found no place at first. One that then sent nothing is in none of the numbers (PAN-7653) |
| `longestGapMs` | the longest time from a refusal to the next place of the same caller in the same process |

A refused look is missing until its caller gets the next place. A record from before PAN-7499 has `enforced: false`: the limit refused nothing then, and the numbers are an estimate of what it would have done: a gap ended when a place was free, or when the caller had its next one (PAN-7743). The hours leave one line each in `~/.overdeck/github-quota/hours.jsonl`, the newest 72, 90 seconds after they end or at the shutdown. A look that is still missing then has the time until then as its gap. Without a shutdown that is at least 90 seconds, so it shows as late, though its end is not known. The line of the start is written 90 seconds after its 5 minutes for the same reason: what was refused in them has found its place by then.

In the report of a start, `automatic` are the looks, and `work` and `writes` stand beside them. A record without `work` is from before PAN-7520 and has all three in `automatic`, so nothing compares it with 20.

Each start leaves one line in `~/.overdeck/github-quota/starts.jsonl`, the newest 50 (`start-record.ts`): 90 seconds after minute 5, or at the shutdown when that comes earlier. `pan doctor`, `pan doctor github-quota` and **Settings → Network** show the last one. `otherCommands` in it is the number of `gh` commands that other processes ran meanwhile, from the ledger. In the ledger, `at` names the code that sent a request, and `about` what it is for: who waited for a pulse (`pulse for: …`), or the pull requests, issues or branches that it names, 20 at most (PAN-7576). Both stay on this machine.

**The test of a start.** `tests/integration/github-start-budget.test.ts` runs the real services of the server and the real Deacon patrol for 5 simulated minutes against a made-up GitHub: cold, after a quiet restart, and after a restart with two changed repositories. `scripts/github-start-ceilings.txt` holds the most requests each caller may send in the last two; a caller without a row may send nothing. No `gh` may start for a read. The file only goes down: `scripts/lint-ratchet-audit.sh` refuses a raise or a new row, also in a commit that names an issue. When your change asks less, lower the row to the highest of 5 runs. When the test does not know a question that your change asks, teach the made-up GitHub the answer in `github-start-world.ts`. `github-start-open-tabs.test.ts` starts the same world as a person has it: 210 closed tickets that still have a branch, kept answers from yesterday, and open tabs that ask before the first answer (PAN-7637). GitHub sends its messages there through the real receiver, with a merge in minute 1 (PAN-7464).

**What counts by hours or days** is due all at once after a night off. So in the first 10 minutes of the server the last known answer counts, or the work waits: the daily count of the tickets, the labels of the pipeline, the tickets of the statistics, the check of the GitHub App, who has the App, and the name of the `gh` user (`start-wait.ts`, PAN-7657). A new job of that kind has to do the same. The test starts a server that was off for 25 hours: at most 19 looks, and nothing is missing for more than 60 seconds. One exception is known and named in the test: the same start with a merge in minute 1 has 21 looks, and the facts about one pull request are missing for up to 105 seconds.

The start with messages has at most 20 looks. When it has more, the text of the failure names each cause, how often and in which seconds. `github-start-causes.ts` lists why the real starts of 2026-12-27 and 2026-12-28 looked at GitHub. Each of these causes must be seen in the test or have a reason, and a look whose cause is not in the list fails the test too. When a live start shows a cause that is missing:

1. Take its name from the ledger (`~/.overdeck/github-quota/ledger-<hour>.jsonl`): `caller`, and one function of `at`.
2. Add it to the list with the fewest and the most lines that a start had.
3. Make the test show it: another open page in `openTabs`, or another message in `github-start-events.ts`. Only when that is not possible, write down why.

A green test does not prove that every live start stays below 20. It proves it for this one. `tests/integration/github-one-connection.test.ts` runs server, Deacon and three agents over real sockets and counts the connections.

## Work and its ceilings

`withGitHubEvent(kind, subject, run)` in `src/lib/github-quota/event.ts` says which piece of work a request belongs to,
for example `close-out PAN-1` (PAN-7501). Everything that `run` sends belongs to it, in every process.

- The outer event wins: a review that a merge starts is part of the merge.
- One exception: the step after a merge (`after-merge`) is always its own event. It runs inside the merge, so both would
  count as one of about 45 requests, above the ceiling at every merge, and neither number would say anything.
- What nobody waits for goes on as its own event when the outer one ends. What an event only starts, such as the next
  merge of a queue, runs in `outsideGitHubEvent`.
- A live read of a patrol names its work: `decisionRead({ kind, subject }, read)`. Without it the code does not compile.
- An event ends with its function. What a timer started inside does later has no event.
- Open it around a promise, never around an Effect. The context goes through `Effect.runPromise`, but not through a
  fiber of the HTTP server.

| Kind | Opens in |
| --- | --- |
| `close-out` | `issue-close-out.ts`, `pan close`, and the patrol from the holds of one issue on. What the patrol does before is a look |
| `review` | `withReviewLifecycleGuard`, and the webhook that starts a review |
| `review-remarks` | `relayCodeRabbitReview`, `releaseHeldCodeRabbitReviews`, and the verdict that a starting work agent reads (`assertWorkspaceStackHealthyForSpawn`) |
| `red-check`, `test-result` | `relayCiFailureFeedback`, `recordCiTestGatePass` |
| `verification` | the verification worker, and the check of a release after a message about its deployment (`handleDeploymentStatus`) |
| `planning` | the route `complete-planning` |
| `merge` | `triggerMerge`, each issue that the merge queue looks at, a due row of the automatic merge (`processDueEntry`), and the door that schedules one |
| `after-merge` | `postMergeLifecycle`, the sweep that finds merges made elsewhere, and the delivery timeline of a new merge, as an event of its own (`PAN-1 timeline`). The timeline of a past merge is a look. The labels of a GitHub ticket are one question and one write over the shared connection (PAN-7541), before 12 to 16 writes with 5 or 6 connections of their own |
| `promote` | `postUatGenerationPromotePayload`, and the check of a batch before it |
| `clean-up` | each closed issue in `closed-issue-reaper.ts`, `askTracker`, `confirmClosedForRemoval`, the clean-ups of Docker stacks and agent folders, and the question whether an issue is closed after an event changed its state (`onIssueStateChange`). The daily question of a later clean-up (`lookIfClosed`, PAN-7767) is a look |
| `conflict`, `blocker`, `operator-push`, `strike`, `advisory` | the live read of the patrol of that name; `advisory` also files the follow-up issues after a merge |
| `issue-write` | closing and reopening the pull request of an issue, the reset or cancel of an issue, the status that the start of an agent sets, each request of `github-client.ts` for one ticket or its labels, and [a request from outside](#a-request-from-outside-pan-7796) |

Each kind has a ceiling, in `GITHUB_EVENT_CEILINGS` and in `scripts/github-event-ceilings.txt`. **It refuses nothing.**
The first request above it is named in the log, `[github-budget] close-out PAN-1 sent 8 requests, and its ceiling is 7`.
It only goes down: `lint-ratchet-audit.sh` refuses a raise. A test over a made-up GitHub can lack something, so the same
numbers are held against real use: each ended event leaves a line in `~/.overdeck/github-quota/events.jsonl` (the newest
500), and `pan doctor` warns about those of the last 24 hours above their ceiling. `pan doctor github-quota` lists every
kind with its count, its highest and its ceiling.

### A request from outside (PAN-7796)

Somebody who asks for work in GitHub, Jira, Linear, Slack, Google Chat or Rally waits for an answer. So everything that
Overdeck asks of GitHub for it is work of the kind `issue-write`, from the first look at the ticket to the last comment.
`asOutsideRequest(subject, run)` in `outside-request.ts` opens it where the message is known to be a request:
`factory-github.ts`, `factory-intake.ts` (Linear, Slack, Google Chat), `factory-jira.ts` and `factory-rally.ts`. The status
comment of a GitHub run is written later by a timer, so `github-mirror-service.ts` opens it for each run that has news. In
low-data mode the first read of such a request is sent at once too. An ordinary comment opens nothing. The start of the
agent needs no work of its own: a `pan` command has no limit, and what it posts to the dashboard counts as asked for.

The limit is only one way to lose an answer. When GitHub does not say whether the sender may write, for whatever reason:

1. The request waits, and the question is asked again after 2, 5, 15 and 30 seconds and then each minute.
2. When the answer comes, the request runs once or is refused. Requests for the same ticket keep their order.
3. After 5 minutes nothing runs. The status comment says that Overdeck could not check the access, and **Redeliver** can
   run the request. No answer never counts as a yes.
4. A waiting request is only in memory. The store keeps its ids, not its text, so after a restart it does not run: the
   ticket gets the line of step 3 (`endLostChecks`).

The other sources send a request again by themselves. `github-start-outside-requests.test.ts` runs a start without a
single place for a look and sends it one request from each source.

## Low-data mode

`network.data_mode` in `~/.overdeck/config.yaml`, or **Settings → Network**: `normal` (default: full speed on every link), `auto` or `low`. A project's config cannot set it. It is read again every 30 seconds, and at once after a save in Settings, so it needs no restart. `auto` is low when a default gateway is an iPhone hotspot's (`172.20.10.1`) or NetworkManager calls the link metered. Both checks are local. User documentation: [configuration/network.mdx](../configuration/network.mdx).

A dashboard that starts in low-data mode resumes no agents and rebuilds no workspace stacks by itself (`start-hold.ts`). It is decided once, at the start: leaving low-data mode launches nothing. `GET /api/network/status` lists what was held, and `POST /api/network/resume-held` lets it go. What the operator starts by hand is never held.

## The pulse

`reader.ts` has one timer. It sends one GraphQL request about the tracked repositories that are due (`pulse.ts`, at most 30 per request): open pull requests, the newest finished ones, when an issue last changed, and the head and rolled-up checks of the default branch. GitHub answers 40 with difficulty and refuses 60. `pulse-plan.ts` (PAN-7683) decides when a request goes out and what it holds.

**Each repository has its own pace.** It is the pace of [the check plan](#the-check-plan-pan-7680), but never shorter than the longest of these that apply:

| Situation | At least |
|---|---|
| Always | 5 min |
| Low-data mode | 15 min |
| No dashboard page open and no agent running | 30 min |

**Whether you can push (PAN-8099).** The pulse also asks each repository for `viewerPermission`, which GitHub answers for the `gh` user, at no extra price. `ADMIN`, `MAINTAIN` and `WRITE` can push, `TRIAGE` and `READ` cannot. It is kept with the default branch (`canPush`), so it is saved, copied to the deacon and known right after a restart. When GitHub did not say, the field is absent, and that counts as your own. `isProjectOfOthers` (`project-repositories.ts`) is true for a project when you cannot push to any of its repositories.

A repository somebody waits on, without webhooks, is asked about every 60 s all the same, or every 2 min in low-data mode. While GitHub is not reachable nothing is asked; the breaker probes instead.

| Name | Which repositories | What it does |
|---|---|---|
| **Required** | Plan `work` or `open`; a saved open pull request of the pipeline until the first answer; whatever is not known: the plan does not name it, or no look worked for 5 minutes | Starts a request as soon as its pace is over, and at once after a start |
| **Background** | Every other awake one | Rides along in the free places of a request. It starts one only when none was answered for 5 minutes (15 in low-data mode; the pace above when none is deferred) |
| **Deferred** | A background one that was not asked about since the start | Its turn has not come. See [Before the first answer](#before-the-first-answer) |

Free places go to a repository of which something is open, then to required ones, then to those that somebody lacks (`movedUp`), and then to the other background ones. Right after a start hundreds can be moved up at once, and they must not push out the project on a page. A repository rides along from five sixths of its pace. One whose answer failed is asked again after 5 minutes, unless the reason is a lasting one. In each group the most overdue goes first. So many repositories cost no more requests than a few; with very many their turn comes later.

`many-repositories.test.ts` counts the requests. One repository is on a page, no events arrive (so the others have a pace of 30 minutes), and nothing changes:

| Repositories | Requests an hour before | Now, in each hour | In the first 5 min | All asked after | Oldest answer |
|---|---|---|---|---|---|
| 1 | 12 | 12 | 1 | 0 min | 5 min |
| 11 | 12 | 12 | 1 | 0 min | 25 min |
| 100 | 36 | 12 | 1 | 15 min | 25 min |
| 500 | 156 | 12 | 1 | 85 min | 90 min |

The limit of 13 an hour, and the place of the project on the page, also hold when other parts of Overdeck lack an answer about every repository right after a start. The same test checks that with 40, 100 and 500. These are the reader's requests alone. Lists of tickets and CI runs have rules of their own ([the check plan](#the-check-plan-pan-7680), [the budget](#the-budget)).

**The short question.** A repository with the plan `quiet` or the reason `no-events` is asked only for its newest pull request and the count of the open ones, beside its issues, default branch and workflows. That needs a whole answer since the start, no known open pull request, nobody who waits, and nothing left open. A count of 0 and the same newest pull request as in the last whole answer confirm both lists (`pulse-marks.ts`). Anything else confirms nothing, also a part that GitHub left out, and the whole question follows. A webhook about the repository makes the next question a whole one.

### A repository with more than 1000 open pull requests

Overdeck never reads the whole list of such a repository (PAN-7902). It tracks its **own part** (`own-part.ts`), and that is no fault: the check works, and the page says that it shows only these. The pulse asks for the count of the open ones, and for:

| What | How | At most |
|---|---|---|
| Those that are waited on, watched, followed or linked, and those found before | By number | 50 |
| Those on the branches of this computer: checked out in a worktree first, then the local ones of the pipeline with the newest commit first (`work-branches.ts`) | By branch, 5 each | 30 branches |
| Those that the signed-in account opened | One search, `author:@me` | 50 |

- **The limits.** A count above 1000 makes a repository large. Its whole list is read again only at 900 or fewer, so that one near the limit does not read 10 pages again and again.
- **Not tracked:** a pull request on no branch here, that nobody here watches or linked, and that another account opened. It is not known, and that never means closed.
- **By number once found,** because the search of GitHub can lag behind.
- **Forks.** Asking for a branch name also finds pull requests from forks. A branch whose 5 answers are all from forks does not count as asked for, because one of the repository itself can be hidden behind them.
- **All or nothing.** When GitHub leaves out a part of the answer, the own part keeps its numbers and its time, and the check failed.
- **After a restart** the saved own part says what to ask for, so the first question is already the narrow one.
- **No extra requests.** The own part goes with the ordinary pulse. A `refresh()` by a reader that lacks an answer about such a repository is left out once its own part is confirmed. A change, `soon` and a person's request still ask.

**A repository that always fails stops no other.** GitHub says "Resource limits for this query exceeded" with HTTP 200 and nulls, and `askPulse` treats that as no answer. The repositories of a request that was too large become **suspects**: they are asked after the others and in halves, until one is alone. The one that fails alone waits 5 minutes, then twice as long each time, up to 6 hours. After such a failure a request holds half as many, but not fewer than 8, for 6 hours.

These ask for a pulse early, and share one: a `refresh()` and the end of an outage. Between two such pulses are at least 30 seconds. An opened page only makes the reader judge the table again: a pulse goes out if the pace of a repository is over. A webhook that leaves a review decision or `mergeable` open asks for one 10 seconds later. For repositories nobody waits on, these are at least 2 minutes apart, and 15 in low-data mode. A `refresh()` without a repository asks about all awake ones for a person, and else only about the required ones.

A missing answer asks for nothing while nobody can get one (PAN-7746). When the last check of a repository failed for a lasting reason (single sign-on, not found, no access; `isLastingFailure`, [DASHBOARD-ARCHITECTURE.md](DASHBOARD-ARCHITECTURE.md), "How old a project's facts are"), a `refresh()` or a snapshot ask about that one repository is left out. A change, `soon` and a person's request still ask, although the reader lets a failed repository be asked about only once in 5 minutes. **Such a repository keeps its turn in the pulse:** that notices that a reason went away. So no timer of its own is needed.

A pulse says which few things need a read of their own. These are REST requests with an ETag where they repeat, one at a time:

- the check rows of a pull request in the **interest set**: on an issue branch (`feature/`, `strike/` or `bypass/` plus an issue id), watched, or waited on, also by an item of a managed bot (PAN-8445). The first read of a commit goes out together with that of up to 9 others, as one GraphQL question (`checks-batch.ts`, PAN-7532), and only an answer that names every row counts. Later reads, and commits that the question did not answer, are read alone;
- the checks of such a pull request while they are red, because an advisory failure hides a required rerun that passed: every 5 minutes when somebody waits, else ever more rarely, up to an hour apart;
- a pull request that is no longer open, to learn whether it merged;
- the list of a repository with more open pull requests than the pulse asks for, up to 1000 of them;
- the CI runs of the project's branch, for an hour after somebody asked for them.

**Limits.** The reader stops at 300 requests an hour for each of the App's, the `gh` user's REST and the `gh` user's GraphQL limit, 304s included. In the first two minutes it makes at most 6 of the detail reads; the question for the first checks is none of them. The checks of a pull request that somebody asks for (`wantChecks`) are read at once all the same: a wait, or a test check that ended green on a commit whose checks were not read yet (PAN-7529). The whole list of a repository with [more than 1000 open pull requests](#a-repository-with-more-than-1000-open-pull-requests) is never read.

## The check plan (PAN-7680)

The check plan says for each repository how often it needs a look, and why. **It decides which projects are gathered, when the CI runs of their main branch are read, and how often the pulse asks about a repository** ([The pulse](#the-pulse)). `check-plan-log.ts` looks each minute and hands the plans to the reader through `check-plans.ts`, where they count for 5 minutes; one look runs before the reader starts. What sleeps is left out of all (next section).

`decideRepository` (`src/lib/github-state/repository-priority.ts`) is pure. `src/dashboard/server/services/repository-facts.ts` reads its facts, each source once per look, and asks GitHub nothing about a repository. The first row that applies counts:

| Kind | Reasons, in this order | Pace |
|---|---|---|
| `work` | `agent`: an agent runs in the project, or a conversation works or waits for an answer. `merge`: a merge is scheduled, queued or running. `batch`: a merge batch is being assembled or is ready. `watched`: somebody watches a pull request. `waited-on`: a wait, the deacon or a merge holds the repository. `open-pull-request`: the pipeline's or a followed pull request is open, and events do not arrive. `not-known`: one of these could not be read | 1 min; 2 min in low-data mode; 15 min with events |
| `open` | `on-screen`: a visible page shows the project | 5 min; 15 min with events or in low-data mode |
| `regular` | `starred`; `used`: in the last 7 days; `no-events` | 30 min |
| `quiet` | `none` | 6 h |

"With events" means that the webhook relay is healthy and the GitHub App is installed for the repository. A repository that sent nothing for a day may simply be still, so its silence is no sign. What cannot be read counts as its strongest answer: a failed look never makes a repository quiet. A repository takes the highest kind of all its projects, and a project the highest kind of all its repositories (`projectPlan`). A repository is due one pace after the older of its last answers about pull requests and issues, and at once when it was never read.

**What it decides: the details (PAN-7681).** The details are what a gather reads for one project: branches, pull requests, plans, workspaces and pipeline membership. A **turn** is one gather by the rotation (`startProjectResourceConvergence`). `details-plan.ts` has the rules and `project-details.ts` starts everything that gathers. Each project belongs to one of two groups:

| Group | Projects | A turn |
|---|---|---|
| `round` | Plan `work` or `open`, or a page names the project now. Also whatever is not known: before the first look, after a failed look, without a GitHub repository, with a GitLab repository, or with a repository that the local state does not know (always with `github_reader.mode: off`) | in each round of 5 minutes, because local facts change without an event |
| `pace` | Plan `regular` or `quiet` | only when it is due |

The **last good read** is the older of the last full scan and the last read of the pipeline data; before the first scan, the time of the list kept from before the start. A `pace` project is due when one of these holds:

- it has no last good read, or that lies in the future because the clock was set back;
- its pace is over, less 30 seconds;
- the pulse has **news**: an open or finished pull request with a pipeline branch, not from a fork, changed after the last good read less 5 minutes. So a lost event wakes the project, also one from while Overdeck was down;
- its last turn brought no good read and is 30 minutes old.

A `pace` project that was never read has no turn while it [waits for room](#the-budget) (PAN-7682).

No project gets two turns within 5 minutes, less 30 seconds. When both groups have a due project they alternate, and within a group the longest waiting goes first: a project with an agent waits for at most one other turn, also as the last of 500. Events and changed tickets gather a project at once, without a turn. A peer dashboard has no plan and gives every project its turn.

**The CI runs of main follow the details.** The CI refill (`src/lib/overdeck/project-ci-fill.ts`) asks GitHub about a `pace` project at most once after each gather. A read that failed or was refused may be tried in the next pass.

The CI of a project of others (`isProjectOfOthers`, PAN-8099) is read only while it has a star or a page shows it. Opening its page and a new star read at once. When the stars cannot be read, each project counts as starred. The pulse still asks about the head of its default branch: one question serves up to 30 repositories.

**What it saves.** The most requests of each caller in the first 5 minutes of a start, in the small world of `tests/integration/github-start-budget.test.ts` (11 repositories; the ceilings of `scripts/github-start-ceilings.txt`, the highest of 5 runs):

| Start | Caller | Before | After |
|---|---|---|---|
| nothing changed | `github-state` (the pulse) | 2 | 2 |
| two repositories changed | `ci-repair` | 4 | 2 |
| two repositories changed | `close-out` | 2 | 2 |
| two repositories changed | `github-state` (the pulse) | 2 | 2 |
| two repositories changed | `issue-poller` | 1 | 1 |
| two repositories changed | `pipeline-membership` | 1 | 1 |

With 500 projects and an agent in one of them, 6 hours have 578 gathers with the plan and 10,650 without it (`tests/unit/dashboard/project-details-many.test.ts`). `tests/integration/github-start-details.test.ts` starts Overdeck with a quiet project of which only main moved, of which a ticket changed, and that a page opens.

**The log.** `check-plan-log.ts` looks each minute, in the primary dashboard only, and hands the decisions to the reader and to the plan of the details. It writes one line an hour, or none when nothing was asked and no turn came round:

```text
[check-plan] last hour: 12 questions to GitHub about 340 repositories (40 whole, 300 short), at most 4 min late; details: 120 turns came round, 14 were used, 106 had nothing due; CI of main: 9 reads wait for their project's turn. Now: work 3, open 1, regular 40 (31 only because no events arrive), quiet 169.
```

With sleeping projects the line ends "12 projects are asleep and were not checked.", and their repositories count in none of the numbers. Without a question it says "no question to GitHub".

- **Questions:** requests that GitHub answered or refused as too large (`takePulseCounts()` of the reader).
- **Repositories:** summed over the questions, so one that was asked about twice counts twice. **Whole** and **short** are the two kinds of question.
- **Late:** the longest time that a repository waited after its pace was over. With several hundred it is more than an hour, see the table in [The pulse](#the-pulse).
- **Turns:** how often the rotation could give a turn, how many projects got one, and how often no project was due.
- **CI of main:** how many projects' reads of the CI runs wait now for the next gather of their project.
- **Now:** the repositories of each kind at the last look. "Only because no events arrive" counts the reason `no-events`.

### Tickets and code in two repositories (PAN-8020)

A project with `issues_repo` counts as two repositories here, each with its own pulse and its own row in the check plan (`repository-facts.ts`, `project-repositories.ts`). The issues of the tickets repository are the project's tickets, and the pull requests, checks and default branch of the code repository are its code. The same number or the same branch name in the other one says nothing about a ticket. Readers that have an issue ID ask `resolveGitHubIssue` or `resolveGitHubPullRequestRepo` for the repository, and never take one from the other.

## Sleeping projects (PAN-7684)

A person can put a project to sleep. It **rests** while it is asleep and nothing keeps it awake, and only a resting project is left out of periodic checks. `src/lib/projects/resting.ts` is the one rule that every loop asks: `isProjectResting(key)`, `isRepositoryResting('owner/name')`, `isLinearResting()` and `withoutResting(projects)`. For a ticket or a path, `src/lib/projects/resting-issue.ts` has `isIssueResting` and `isPathResting`.

- **Who works it out.** `src/dashboard/server/services/project-sleep.ts` looks each minute, before the first pulse, and right after a person changed something. It hands the list to `setResting` for 5 minutes. What keeps a project awake is `SLEEP_BLOCKERS` (`packages/contracts/src/project-freshness.ts`). A source that cannot be read keeps all awake.
- **How the Deacon gets it.** Every 200 of the local GitHub state (`src/dashboard/server/routes/github-state.ts`) has `resting`, and `src/lib/github-state/remote-local-state.ts` hands it to `setResting` in the Deacon's process for as long as that answer counts (90 s).
- **A list that is too old counts for nothing.** When the dashboard stops, the Deacon checks everything again.
- **A repository rests with all its projects.** Linear is one request for all projects, so it rests only when each project with Linear issues does.
- **Resting is "not due", never "not registered".** Rows, marks and kept answers stay. A missing project would lose its rows, and a missing mark would start the slower fallback reads. So filter where a loop decides what is due, not where it lists what exists.
- **A person's request is not left out.** Refresh now, opening the project and every deliberate read ask as before. So does a wait, a hold or a webhook event for the repository.
- **Its age stays its own.** A poll of Jira or Rally that leaves a project out moves the time of the tracker, but not that of the project: `issuesChecked(tracker, key)` in `issue-data-service.ts` answers with the project's last read, also after a restart. So opening it checks it, however recently another project was polled.
- **Waking up** asks GitHub about the repository at once (`onWoken`).

| Loop | What it leaves out |
|---|---|
| `src/lib/github-state/reader.ts` | The repository in the pulse, in the first checks and in retries that nobody asked for |
| `src/dashboard/server/services/github-state-service.ts` | Reads of one resting repository; it also wakes them |
| `github-issue-schedule.ts`, `github-issue-lists.ts` (same folder) | Issue lists |
| `issue-data-service.ts`, `jira-issue-poller.ts`, `rally-issue-poller.ts` | Polls of Linear, Jira and Rally |
| `project-resource-refresh-queue.ts`, `resource-warm-up.ts` | Periodic scans of a project's details, and the first scan after a start |
| `pull-request-sync-service.ts`, `src/lib/overdeck/gitlab-mr-listing.ts`, `src/lib/overdeck/project-ci-fill.ts` | Pull requests, GitLab merge requests, CI of main |
| `auto-merge-scheduler.ts`, `uat-train.ts`, `strike-review.ts`, `approval-at-head-refresh.ts` | Automatic merges, merge batches, automatic reviews, approvals |
| `red-main-watch.ts` | Only the repeated read of a run that has not finished. The project stays in the loop, or its Needs-you row would never go |
| `check-plan-log.ts`, `issue-states-known.ts` | Its part of the numbers and of "not checked lately" |
| Deacon: `verifying-on-main-listing.ts`, `closed-by-reference.ts`, `auto-close-out-deps.ts` (`src/lib/cloister/`) | Lists of merged and closed tickets, and automatic close-outs |
| Deacon: `closed-issue-reaper.ts`, `conflict-repair.ts`, `out-of-band-merge-sweep.ts` | Cleanup, conflict repairs, and merges made outside Overdeck |

A new loop that asks another host about a project uses the same functions and gets a row here.

## Before the first answer

What was known before a stop is kept, and the first pulse says what changed since. So until GitHub has answered it, an automatic read would mostly ask for what is known already (PAN-7441). The **first answer** is there when GitHub answered one pulse after the start and every required repository was asked about, or broke a request. The deferred ones are not waited for.

- **The first pulse goes out at once.** Automatic reads wait for its answer: every call in the `background` lane, at the door (`src/lib/network/first-answer.ts`), and every `decisionRead`, because a timer's decision from before the answer rests on old facts. `foreground` calls, writes and the pulse itself are sent without waiting.
- **They wait at most 10 seconds,** counted once from the moment the pulse was asked for, not for each call. After that, or as soon as the pulse failed, they end as "not known": `NetworkPausedError` with a reason of its own, `not-yet`, for which `isNoAnswer` is true. That goes on until a pulse is answered. There is no time after which readers ask on their own.
- **Two exceptions,** because waiting cannot help: the reader is off or has no repository to ask about, and the pulse failed twice in a row because `gh` has no valid login. Then reads go out as if nothing were held.
- **One repository without an answer,** while the pulse itself came, holds nobody. The close-out waits 15 minutes for it, counted from the first look at which the repository was not deferred, and then asks. Otherwise the issues of a repository that the `gh` user cannot read would never close.
- **A deferred repository makes nobody ask GitHub about it (PAN-7683).** Its state is null like any other that is not known, so each loop that asks GitHub when the state says nothing first asks `isRepositoryDeferred('owner/name')` (`src/lib/github-state/deferred.ts`), and leaves the repository for its turn. A `refresh()` about a deferred one that nobody asked for sends nothing: it moves the repository to the front of the next request. A person, a change and a wait ask as always. The list counts for 5 minutes after its last renewal, and is empty while the reader is off or no pulse was answered for 15 minutes, so a broken reader hides nothing. The Deacon gets it with its copy of the state.
- **The door is only the safety net.** A call held there was already decided on. A patrol that chooses what to ask by what changed must wait before it chooses: start it through `whenGitHubKnown(pass)` (`local-state.ts`). It runs the patrol once the answer is there, skips this tick when there is none, and starts it at once where no GitHub state is served. A new patrol uses it too. The deacon does so for the closed-issue reaper and the automatic close-out; its other routines are not held up. A page that chose by "not known yet" waits with `firstAnswer(…)` and then looks at the local state again, as `issue-mr-url.ts` does for the address of a pull request (PAN-7637).

The CLI and a peer dashboard hold nothing.

## Reading the state

`gitHubLocalState()` (`local-state.ts`) answers from memory. `openPullRequests`, `finishedPullRequests`, `pullRequest`, `pullRequestByHead`, `issuesChangedAt` and `defaultBranch` each return `{ value, confirmedAt, restored }` or **null**. `ownPullRequests` adds the `branches` that were asked for.

- **Null means "not known".** It never means none, closed, merged or green. The caller shows it as unknown, or asks GitHub.
- `openPullRequests` is the complete list, and null for a repository with [more than 1000 open ones](#a-repository-with-more-than-1000-open-pull-requests). A reader that wants the ones that are known uses `openOrOwn(state, repository)` (`own-part.ts`): all, or the own part.
- **Absent from the own part does not mean closed, and not "none".** A reader that concludes something from a missing pull request first asks `knowsBranch(state, repository, branch)`. Only when it is true was GitHub asked for that branch. Otherwise the answer is "not known". Readers of the listing (`pr-listing.ts`) ask `isPartialListing(rows, branch)`. `readOpenRepoPullRequests`, the list of the merge train, stays null for such a repository.
- An empty array is an answer: GitHub said there are none. So is `NO_ISSUES` (`'none'`) from `issuesChangedAt`: the repository has no issues.
- A repository can still be null when `current()` is true: it is deferred, or its question failed. Ask `isRepositoryDeferred` before you fall back to GitHub.
- `confirmedAt` can be 30 minutes or 6 hours old for a repository in which nothing goes on. That is its pace, not a fault.
- `current()` is false until the first answer after a start, and in the deacon also while its copy is too old.
- `checksRead: false` on a pull request means that nobody read its checks. Its `checks: 'pending'` says nothing then.
- `referenceLines` on a pull request are the lines of its text that can name a ticket, such as `Closes #12` (`referenceLinesOf`, PAN-8314). They cost no request: webhooks and REST rows bring the text anyway, and the pulse asks for it only on the newest finished pull requests, which it lists already. The rest of the text is not kept. Null means that the lines are too long to keep, absent that no answer had the text yet. Both mean "not known".
- **Whether main is green for a merge** (PAN-8314): `blocker-landings.ts` uses `ciViewOf(repository, branch, undefined, null)` (`github-wait/sources.ts`), which answers from memory without a request. `defaultBranch().checks` is no substitute, because the pulse counts advisory checks in it. See [BACKLOG-SEQUENCING.md](BACKLOG-SEQUENCING.md#when-a-blocker-releases-its-dependents).
- `refresh()` asks for a pulse, `hold(repository)` keeps a repository in the waited-on cadence, `onChange` reports changed repositories.
- The function itself returns null in a process without a provider and in `off` mode.

**Decisions read GitHub live.** The state selects candidates. A merge, a posted verdict, a Definition-of-Done check, a close, and whatever deletes something make a fresh foreground read. If GitHub does not answer, the action does not happen.

The local state has no age limit: it can be hours old while GitHub answers others, for example after the reader's hourly limit. So these ask, whatever it says:

- **A due automatic merge and the schedule door** ask through `decisionAnswer` (`decision-read.ts`), in the foreground. No answer is no refusal: the row keeps its place and says that GitHub does not answer. The looks before that (`previewIssueMergeGate`) go out in the `pulse` lane, once per change of the pull request.
- **"Already merged"** before a merge is believed only from GitHub (`getIssueStateBeforeMerge`): the local state may know an earlier pull request of the issue and not yet the new one.
- **A red main** also holds a merge whose text cannot be read.
- **A `.venv`** is deleted only when the tracker says closed now or GitHub says merged now (`isIssueFinishedNow`). Silence keeps it.

**The deacon** has a copy (`remote-local-state.ts`): it asks the dashboard's `GET /api/github/local-state` over localhost every 30 seconds. Until the dashboard has its first answer, the deacon sends `first=1`: the route then answers after the first pulse, or after 10 seconds with `waiting: true`, and the deacon asks again 5 seconds later. Its own automatic reads wait meanwhile. Without an answer for 90 seconds, everything in the copy is null, and the reaper and the close-out do not start. The dashboard ends a hold that the deacon has not renewed for 90 seconds. A peer dashboard has no reader, because it receives no webhooks.

**The saved file.** `~/.overdeck/github-quota/state.json` keeps the last state, written at most every 30 seconds and used for 7 days. After a start, `gitHubLocalStateForDisplay()` answers from it with `restored: true` until GitHub confirms it. Only a page that shows its age may use that; `gitHubLocalState()` returns null instead. One thing is reused: the check rows of a head commit that had passed, when the pulse says that this commit still passes.

## What webhooks write

| Webhook | Effect |
|---|---|
| `pull_request` | state, draft, title, head, base, author, review request, and `mergeable` when the payload has it |
| `pull_request_review` | asks for a pulse; a single approval never sets the review state, because it may not satisfy the required count |
| `check_run`, `status` | the checks of that commit, kept per commit because they can arrive before the push that makes it a pull request's head |
| `check_suite`, `workflow_run`, `push` | the CI suites of the project's branch, in the commit ring (`github-wait/commit-ring.ts`) |
| `issues` | when an issue of the repository last changed |
| `issue_comment` and the review events | nothing in the store; an open page reads the discussion again |

Facts with an older `updated_at` than the store holds are dropped, because GitHub does not order deliveries. Checks are judged by the shared rule in `src/lib/ci/checks-rule.ts`; advisory checks (CodeRabbit) do not count. When a pull request merges, the store clears `mergeable` of the other open ones on the same base and asks again, because GitHub sends no event for that.

A test check that ends green asks nothing while another test check of the commit still runs (`otherTestChecksRun`). Once in 2 minutes one of them reads the pull request all the same, because an event can get lost. After the last one, GitHub is read before the pass is recorded.

`workflow_run`, `push` and `issues` are optional events of the GitHub App. Without them the pulse finds the same things later. See [GitHub App](../configuration/github-app.mdx).

## What the operator sees

`GET /api/network/status` carries the data mode, the hosts that do not answer, the age of the GitHub data and what a start held. It makes no request itself. The page gets it through the page-status push (`services/page-status.ts`), checked every 15 seconds while a page is visible.

The top bar has one item (`NetworkStatusChip.tsx`, texts in `lib/networkStatus.ts`), and only when something is not normal: `Offline since 14:05`, `Low data: iPhone hotspot`, `<host> not reachable since 14:05`, with ` · GitHub data 42 min old` when it is older than it should be. An outage says the time alone until it is a day old and then the day alone (`Offline since Dec 26`), because there is no room for both; the tooltip has both (PAN-7475). It is shortened below 1440 px, so no button beside it leaves the window. `NetworkMenuNotice` says all of it first in the health menu at every width. Below 900 px the bar has no room for it, and `NetworkSign` marks the health dot instead, and `/m` has `mobile/NetworkLine.tsx` below its header (PAN-7408). All of them share one query. `tests/pan-7408-network-notices.spec.ts` measures the widths.

### What survives a restart (PAN-7419, PAN-7420, PAN-7437)

What was known before the stop is still true until the pulse says that something changed. So these readers keep their answers in `~/.overdeck/github-quota/kept-<name>.json`, each under a mark, and ask GitHub again only when the mark moved. An entry older than 7 days is dropped. The files are a cache: without them everything is asked once more.

| File (who writes it) | Answers | Mark |
|---|---|---|
| `kept-close-out` (deacon) | The merge of a waiting issue; why it waits; the entry that is up about a closed one | None, a merge and an entry stay; the issue's `updatedAt` and the pull requests that name it, those of every member project included, for at most 6 hours, a missed Definition of Done for 30 minutes |
| `kept-close-out-listings` (deacon) | The issues labelled `verifying-on-main`: the open ones, and those that a merge closed in the last 7 days (PAN-7611) | Newest issue change, `none` without issues |
| `kept-close-out-searches` (deacon) | Issues that another pull request closes | Newest issue change and head of the default branch. When that moved, one question for all repositories brings the issues that changed since and the pull requests that merged since; each repository is searched as a whole about once a day, one at a look (PAN-7496) |
| `kept-reaped-issues` (deacon) | Closed issues whose leftovers were removed, and when GitHub was asked last | Newest issue change; within 6 hours of the removal, none. After that the folder is looked at first (`closed-issue-recheck.ts`): while files keep it and nothing of the issue runs, nobody is asked; otherwise one look a day asks whether it is still closed |
| `kept-membership` (dashboard) | Merged branches of the pipeline; which issues changed since when. The states of issues are in memory only (PAN-7640): the closed ones are kept by `known-closed-issues.ts` | Newest issue change; a branch that was not merged: head of the default branch, or the newest merges since it was read |
| `kept-issues` (dashboard) | Issues that no list holds, without their text | That GitHub named no change of the issue since (`src/lib/issue-changes.ts`). Before the changes are known it answers only with the title, which says nothing about the state (PAN-7531). While that is not known, right after a start, a background question waits for it, 10 seconds at most, and says nothing about the issue meanwhile (PAN-7648) |
| `kept-ci` (dashboard), CI record | The finished CI of a default branch, as the CI refill read it. It is written into the empty record after a start | Its head and its checks; a finished red also the UTC day |
| `kept-ci` (dashboard), missing workflow | "This repository has no `ci.yml`" | The folder `.github/workflows` of the default branch, by its git id; its head while the pulse does not say the folder |
| `kept-ci` (dashboard), red-main patrol | The settled verdict on a default branch, with the CI record it was read beside; the recovered runs that are written down | Its head and its checks; a quiet red also the UTC day and the newest pull request; a recovered run none |
| `kept-pull-requests` (dashboard), `kept-pull-requests-deacon` (deacon) | What a look knows of a pull request: facts, verdicts, reviews | Its head, state, draft, `updatedAt` and decision |
| `kept-ci`, `last:` (dashboard) | The last finished CI of each project, with its commit | Nothing: it is only shown, in the chip, the project line and the Flywheel page, until GitHub was asked or tells something. It is marked `lastKnown`, and whoever decides something (`readProjectCi`) does not see it (PAN-7660). A page shows it without a signal colour, and says of a failing one how old it is. A project that was green and where nothing goes on is asked about from the second pass on; one that was failing in the first (PAN-7623). Up to 10 failing ones go into one GraphQL question (`main-ci-together.ts`), the one used last first. What that question does not answer completely is read for the project alone. At most 3 questions about failing projects pass a full limit in a start (`RED_PASSES`); the others take a place when one is free. A project on an open page without a confirmed state always passes |
| `app-installations.json`, `repo-notes.json` | Which installation of the GitHub App covers a repository, and which repositories have none | Two lists are read every 6 hours: the installations, and the repositories of each one that has selected ones. A repository in neither is asked about by itself once, because its account may have been renamed; that answer holds while the lists say the same. The regular question brings the name that a repository has now, and with it a renamed one is found in the lists, also after a "no" under its old name. What looks at every project again and again, the hint whether events arrive and the page that shows who acts on each repository, takes the lists alone: its "no" can be wrong until they are read again, and is stored nowhere (`appSeemsToCover`, PAN-7743). The events `installation` and `installation_repositories` make Overdeck ask again at once. When both an installation and "not installed" are kept, the newer one counts: a note goes when the App is found (PAN-7657) |
| `kept-pull-requests` (dashboard) | The checks card of an issue page; the last 100 finished pull requests of a repository; the merged pull request of a branch that is older than those, or that it has none | The same and its checks; none, but only while the first pulse reaches back to them; none, a merge is final. "None" stands until the ticket changes, the branch gets a new commit or its own pull request merges, 24 hours at most (PAN-7749) |
| `kept-timeline-jobs` (dashboard, PAN-7573) | When the CI jobs of the finished runs of a merge waited and ran, until its delivery timeline is recorded | The `updated_at` of each run |
| `kept-starts` (dashboard, PAN-7440) | When timed work last ran and what it found: agent program updates, operator memory, the vault | An owner, not a state: the hash of the vault's address, or a fixed mark |

**That a branch has no merged pull request (PAN-7749)** is for the pages alone. What decides, merges or deletes asks GitHub and never reads it. The merge that ends it is one of the same branch of the same repository, read from the local list of finished pull requests without a question; one from a fork or from the second repository of a project says nothing. When 30 pull requests changed since, the list may not reach back, and GitHub is asked. The end of the 24 hours counts only after the 5 minutes of a start. It is there for a merge that was pushed to the default branch without a pull request, which no list names. The rule is in `src/lib/overdeck/no-merged-pull-request.ts`. A repository that the local state does not hold is asked about once in each process, as before.

`kept-starts` is not about GitHub. It lets a start do only what is due (`services/kept-starts.ts`): work whose time passed while Overdeck was off runs once after its boot delay, the rest waits for its time. A run that was skipped by low-data mode, switched off or ended offline is not kept. The next poll of Linear, Rally and Jira and Linear's last full read are kept the same way in `cache.db` (`services/kept-polls.ts`), under a hash of the tracker's configuration.

- A look at a pull request (`previewPrFacts`, `previewIssueMergeGate`) takes its checks and whether it can merge from the local state and lays them over the kept answer. So a check that ends or fails, and a main that moves, cost no read. When GitHub has not said for 5 minutes whether it can merge, one read asks.
- **A look needs a reason (PAN-7575, `src/lib/github-state/pr-events.ts`).** A label, a new title, a comment or a review without a verdict moves the time of a pull request and changes nothing that a look brings. While events show that this is all, the last look stands. So does a look that was asked for at least 10 seconds after an approval, when the pulse names the time of that approval later. A review with a verdict, a dismissed review, a comment with a verdict marker (new, edited or deleted), a push, another base, and any change that no event explains lead to a look. 15 minutes after the first change that no look has seen there is one in any case, and after a time without network nothing is explained. The Deacon hears no events, so it asks the server as before. A look that proves no approval of the commit does not stand once its checks are green: then a lost approval would be all that is missing (PAN-7576).
- The rows of the local state carry what a decision judges by: the link of a commit status (a Dagger Cloud status is a test check by it) and, apart in `advisoryRows`, the advisory checks. `github-consumers-hour.test.ts` compares a look with a live read for each kind.
- While GitHub says that a commit is pending and no known row runs, the reader asks for the commit statuses as well, at most once per pulse and more rarely while nothing changes. Until they answer, `statusUnknown` is set and a look says pending, not green.
- One GraphQL query (`pull-request-batch.ts`) answers all pull requests that changed, up to 20, with facts and reviews. It gives the types `gh pr view` gives, so a look and a decision judge alike. Decisions do not use it.
- A pull request that is not listed costs a look nothing and is not known: `error` is set, and it is not open, merged or closed. The list of open ones is complete, so it does prove that there is no open one. A merge that Overdeck has stored is a reason to look, and GitHub is read before anything is done. An issue with code on GitLab asks GitLab instead, which is asked for open merge requests only: none there is not known too (PAN-7434). An issue that spans projects is `prUnknown` while a member's pull request may be among the older ones that are not read, unless another member shows an open one.
- The health check of the Deacon asks the local state whether an idle agent waits for its pull request (`shouldSkipIdlePokeForAgent`, PAN-7484). It pokes an agent when the pull request merged or there is none. While nothing is known yet, it does not poke. An issue with code on GitLab is read live.
- A kept answer may make Overdeck wait or show something. Whatever closes, merges or deletes asks GitHub right before.
- An unfinished or a failed answer is never kept, and neither is a reason that could not be read.
- The CI record and the patrol's verdict are kept only when the pulse says the same about the same commit: a green under `success`, a finished red under `failure`, of the patrol only a quiet one, no runs at all under `success`, `failure` or `none`. A commit that is `pending` keeps nothing, and neither does a CI head behind the head of the branch. After a start the record stays empty until the pulse has confirmed the mark, so an old green is never shown first (PAN-7437).
- A finished red of the CI record is kept until the UTC day ends. The pulse does not show a rerun that passes while another check keeps the commit red, so the red is read again once a day. A red that holds merges is read by the patrol after every start.
- **A project that the CI pass skipped (PAN-7800, `startProjectCiRefill`).** A pass skips a project while the pulse has not named the commit of its main. When a change of the local state names it, the project is asked about at once if somebody waits for it: its last known state is a red that nobody confirmed, or an open page shows it without a confirmed state. All that one answer names share a question, and the limit counts them as in the first pass. The others wait for the next pass, 15 minutes later. Nothing asks GitHub for the commit on purpose.
- An empty CI record after a start is no change for the patrol, and neither is the first record that says what the kept verdict says. While a run of main is unfinished and main is not red, an entry that something runs, or that another workflow passed, is no change either. The patrol reads when the run ended, when anything failed, and once in 5 minutes for an event that got lost (PAN-7530). It compares only the suites that changed since its last look, by their id: a webhook names no link (PAN-7546). For a repository without `ci.yml` the refill takes the head of the branch from the pulse, while nobody has a record yet. The refill takes the CI head from a read of the patrol that is at most 5 minutes old, so a project that got a push costs 2 reads.
- "No `ci.yml`" is remembered only after a real `HTTP 404`, until the folder `.github/workflows` changes (PAN-7477). The pulse asks for the id of that folder in its one question. It does not decide by it, because a workflow can exist without a file on the default branch. A project whose CI branch is not the default branch keeps the answer for one commit. A refusal, a pause or a lost connection says nothing.
- The newest push runs of `ci.yml` on a default branch have one reader, `newestPushRuns` in `src/lib/ci/main-runs.ts` (PAN-7513). The CI record, the red-main watch, a webhook and the refill share its answer when the read began less than 30 seconds ago and after the last event of the branch (`mainRunsMoved`), and when it holds a run of the commit that the event named. An event that says what the last read listed does not count as one, so the first event of each suite after a start costs nothing (PAN-7530). A merge asks `live`: only a read that began after its question answers it. When Overdeck runs failed jobs again, the shared answer is dropped (`mainRunsChanged`). A failed read answers nobody else. Another list of the runs of main goes through it, not beside it.
- **Who may ask for a pulse at once (PAN-7615).** One that somebody waits for goes out 30 seconds after the last at the latest, so whoever counts as waiting sets the pace.
  - *At once:* a page or a patrol that lacks an answer, and an action from here (a merge, a pull request that Overdeck opened, a review request). It does not rely on the event of GitHub, which can be lost.
  - *Not at all:* an event of a pull request, for what it brought. `refreshLocalListing` asks only when the local state does not have the pull request at the time of the event.
  - *With the next follow-up, at most 60 seconds later, 2 minutes in low-data mode:* an approval by Overdeck. The event of the review asks for the review decision too.
  - *The Deacon* gets the answer of the dashboard server when GitHub confirmed it within the last minute. An older one, one that was only saved before the start, or a refresh after a change of its own (`changed=1`) asks GitHub.
  - The ledger names who asked (`pulse for: …`).
- **For a look, the last list of the runs of main stands longer (PAN-7576).** It is always a list that GitHub sent; no event changes it. It stands while no event of the branch came, the pulse names the same commit and the same sum of checks, and it is no older than 15 minutes, or 5 while a run is unfinished. An answer 304 confirms the list that the asking reader got last, as of the moment it asked. A list without the commit that the last event named is not kept. After a time without network it is dropped.

  | Who asks about main | How |
  |---|---|
  | The state reader, `pan ci wait` for main | reads, and fills the list |
  | The watch of main | takes the list when that says green and main was not red before; after a start only one of the last 2 minutes. For a red, the end of a red and anything the list does not say, it reads |
  | The refill of the CI state | takes the commit from the list, and all suites from events when the push came as an event, the pulse agrees and no other commit is as new (`pushedSuites`). An event can still be missing, so this is shown, and the next pass reads the runs of the commit. Else it reads them at once. For a project that is gathered only when it is due, it asks GitHub at most once after each gather, well or not, and before the first gather since the start not at all; what costs no request always runs. A project that a page opens is filled at once, or after its first gather when it was never read and no person used it ([the check plan](#the-check-plan-pan-7680)) |
  | A `check_suite` event | the ring of commits, else it reads (`ciHeadForSuite`) |
  | A merge, a run that is started again | reads live |

- An `issues` or `issue_comment` event carries the whole ticket, so the issue list and the lists of the pipeline take it over at once (PAN-7574, `src/lib/github-state/issue-events.ts`). **It is shown, but confirms nothing:** when the event about one ticket got lost and one about another came after it, the newest change looks complete. So each list keeps the time of its last read, and asks what changed since then 15 minutes after the first change that no read confirmed. Steady events cannot push that read away. A lost event shows then. The lists are read at once, as before, when the pulse names a change that no event brought, after a deleted or moved ticket, after two events of the same second that differ, and after a time without network or a restart. A list that rests on events is not proven complete, and what closes or merges asks GitHub for its one ticket. It is still enough for the tickets that GitHub itself named closed (`restsOnProven`, PAN-7621): one that such a list lacks is not asked about again. Before, one changed ticket made the pipeline ask for all closed ones that have a branch, 207 here. The price: a ticket that is reopened, and whose event is lost, can show as closed for up to 15 minutes. Only a list that was cut off, or a full read that lacks tickets GitHub counts, proves nothing.
- What a `workflow_run` event said is not asked for (PAN-7561). It names the file, the commit, the suite and the state of a run, and the ring of commits (`commit-ring.ts`) keeps them. `ciHeadForSuite` takes the commit that has CI from there once it knows the workflow of the suite. While webhooks arrive, the reader reads the runs of main after its first read only when a suite is unknown, or when the events and the pulse do not say the same about the newest commit (`eventsAgree`), as after a lost event. A merge still asks live, and the watch of a red main reads by itself.
- A look at the watched pull requests reads only the local state (PAN-7624, `services/pull-request-watch-looks.ts`). It starts a second after a change, after the first answer of a start, and every 5 minutes for an event that was lost. The one read of GitHub it may cause is the last check before "checks passed", at most once a minute for each pull request. It is asked for (`asAsked`), because somebody waits for the message. Once everybody who watches was told, nothing more is asked for that commit (PAN-7641). The watch keeps the commit over a restart. A new one is asked about once, as a look, because its run can fail without a check to see (PAN-7643). The minute sweep covers only the watches of pull requests that the local state does not hold: with `github_reader.mode: off`, on another host than github.com, or finished long ago.
- After a merge the entry `merge.completed` asks for no pulse once a webhook said that the pull request is merged: the pulse for the new `mergeable` of the others comes anyway (PAN-7561).
- Which issues changed comes from the question of the pipeline membership, which asks for the changes since its last one. Answers that follow each other make one stretch of time. A gap, a moment before the stretch, and an answer older than the newest change are "not known", and then everything is read (PAN-7496).
- Only what GitHub answered is kept, never an absence nobody asked for: no issue it did not name, no "no merged pull request" from a read that failed. A pull request that is not known after a start is no change either, because only the newest finished ones are known then.
- While the pulse has not said yet what changed, the close-out waits, for at most 15 minutes after the repository's turn came. Then it asks as if nothing had been kept.
- Those 15 minutes are for a single repository that the pulse left out. While no pulse is answered at all, the close-out does not start, see [Before the first answer](#before-the-first-answer).
- What is old is spread out. In the first pass after a start the close-out still believes a reason that only became too old, and a pass examines at most 3 issues at GitHub, the least recently examined first. An issue of which nothing is kept yet waits for the second pass, 5 minutes later.
- An entry of the reaper only makes it skip a folder. When an agent or a session of the issue runs, it asks the tracker all the same.
- A deleted branch does not move the mark of a held issue. Its close-out can follow up to 6 hours later. `pan close` and the dashboard's **Close Out** never read what is kept.

The tickets that the pages show are kept in `cache.db` too, the open ones and those closed in the last days of each repository (`issue_rows`, `github-issue-lists.ts`):

- A repository is asked only for what changed since the last read. All reads go in pieces of 100, the oldest change first. The next piece starts at the moment where the last one ended, and that position is kept. So a read goes on after a refusal, a failure or a restart, and leaves nothing out when a ticket changes between two pieces (PAN-7656). When it was cut off, one question for what changed meanwhile follows its end.
- A ticket that was deleted or moved to another repository is in no list of changes. The event of it takes it out at once. For a lost event, one question a day compares the numbers of open and of recently closed tickets of all repositories, at the earliest 10 minutes after a start.
- The numbers count only when a read has met the newest change at GitHub. An event does not count for that: one before it may have been lost, and a new ticket that is missing here would hide one that is gone.
- Where the numbers differ twice, 5 minutes apart, that repository is read in full: one piece every 20 seconds, behind the pages, which go on showing what is known. At the end the tickets that no piece named are gone.
- A repository whose pieces fail, or that GitHub leaves out of its answer, is tried after 15 minutes and then ever more rarely, at last once a day. The others do not wait for it (PAN-7659).
- A repository of which nothing is known is read without pauses, because somebody waits for it.

The issue lists of the pipeline are kept in `cache.db` (`open-issues`, one list per repository, `src/lib/open-issue-list.ts`), with the numbers known to be closed or no issue (`known-closed-issues`). Their mark is the newest issue change too (PAN-7442):

- A repository whose mark did not move costs no request, also after a restart.
- Repositories that changed are asked about together. The first gather that needs an answer sends one GraphQL question for all of them, and the others find theirs ready. It brings the changed issues with labels and state, the open count and the newest merges. More than 20 issue lists go into a second request; only a repository with more than 100 changes needs further pages.
- An answer holds only for the mark it was asked under. One that is older than the mark is asked for once more after 2 seconds; then the repository is unknown. A list that could not be read to the end is unknown too, never short.
- A count that does not fit the list is given 60 seconds to settle. Only then all open issues are read, which finds a deleted or moved issue.
- A renamed label moves no mark. All issues with a label the pipeline reads are asked for once a day, at the earliest 10 minutes after a start.
- A known closed number is forgotten when the tracker's rows show a change of the ticket, and then asked about. The first rows after a start are only the picture to compare with, never a change (`watchTrackerIssues`, PAN-7637).

`second-start.test.ts` starts a simulated home twice and counts the reads. `main-ci-restart.test.ts` does it for the CI of 11 projects, with the CI record as the real event reducer builds it.

Page rules:

- A page asks the server for something GitHub must answer when it is opened, when it is looked at again, and after a pushed change, at most once a minute (`lib/forgeRead.ts`). Never on a timer, except once a minute for one thing the operator is watching finish, such as a running release. Known exceptions: an open epic makes the server read its tracker about once a minute (`services/epic-read.ts`), and an open issue or workspace page makes it ask for the pull request's URL at most every 30 seconds (`getMrUrlAsync` in `routes/workspaces/workspace-data.ts`).
- An answer with `error` is a failed read. The page keeps the last answer, or says that it does not know.

### A page that a person opens

Its first requests count as asked for, so the budget never refuses what they ask of GitHub (PAN-7600). What the open page refreshes by itself is a look, also after a restart of the server.

- **In the page:** `useOpening(key)` (`src/dashboard/frontend/src/lib/useOpening.ts`) gives the header `x-overdeck-opened: 1` for 5 seconds after the component appeared or its `key` changed, such as another time window. Hand it to the request: `fetch(url, opening())`.
- **In the server:** `operator-lane-layer.ts` believes the header only for a `GET` from a session of a person (`root-session`, `device`, `member`, `phone`). From an agent or a program it changes nothing. The call keeps its lane and gets no right.
- **Asked for is no licence.** What is known is shown at once, and only what changed is asked for. The Flywheel page asks at most two questions, and none when nothing changed. Once a day it asks about six, because all tickets are read then:
  - The open review threads of all repositories are one question (`unresolved-threads.ts`). They are read again after a pull request changed or a thread event came, and else after 30 minutes. The last counts are shown until the new ones are there.
  - The tickets of its statistics (`substrate-issues.ts`) are good for an hour. The full read of a day waits until 10 minutes after a start (PAN-7637). Then one question brings those that changed. All are read once a day and for a wider time window, 100 in each request.
  - Both are kept over a restart (`pages`). Without an answer the last ones stay, and the statistics say when their tickets were checked once that is more than an hour ago.
- The quota panel asks `GET /api/github-quota` once, when it is opened. That makes the server read limits that no response header has shown for an hour.

## Browsing an organization

`/projects/browse` (PAN-7686) lists the repositories of an organization, most of which are no project here. The reader knows only tracked repositories, so this page asks GitHub itself (`src/lib/github-organizations.ts`):

- **When.** Only when a person opens the page, asks for more, changes a filter, searches or refreshes. No timer, no pulse, no refetch when the window comes back. Both reads run in the foreground lane (`withDeliberateLane`), caller `ui`.
- **As whom.** The `gh` login of this computer (`getGhUserToken`), not the GitHub App: an installation says what the App may do, not what this person may see. The first page reads the login again, so a changed account shows after a refresh. A list never mixes two accounts.
- **What it costs.** One GraphQL question for 100 repositories, cost 1. GitHub filters archived repositories and forks. The first page asks for the starred ones in the same question. A search reads the missing pages one after the other, at most 10 for one search.
- **What is kept.** Nothing: no file, no table, no read model, no log line with a repository's name, `Cache-Control: no-store`, and the browser drops the list with the page. So a list never outlives a lost access. When GitHub refuses the organization, the page removes the list at once.
- **The one exception is a star.** `github_repository_stars` in `overdeck.db` holds GitHub's node ID and the owner, never a name. `src/lib/overdeck/repository-stars.ts` is the only door. An ID that GitHub no longer answers is not shown and keeps its row, because a lapsed single sign-on comes back. A repository that is a project here uses the project's star.

A read without an answer is a 200 with `problem`, because a 401 or 502 of our own server means something else to the page.

## Switching it off

```yaml
github_reader:
  mode: off   # serve (default) | off
```

In `~/.overdeck/config.yaml`, then `pan restart`. It is read once at the start. With `off` there is no reader and no local state: every consumer asks GitHub itself, through the same door, so the lanes, the breaker and low-data mode still apply. Use it when the state is wrong and you need to go on; it costs far more requests. `shadow`, a mode of earlier versions, reads as `serve`.

`pan doctor github-quota` shows the last hour's calls per caller, the ones that got no answer, and the refusals.

## Events

The store publishes `github.pr_state_changed` and `github.ci_state_changed` over `/ws/rpc`, in memory only. The read model keeps the open pull requests as `githubPrs` (at most 200, newest first).

## Code

| Part | File |
|---|---|
| Door, lanes, slots | `src/lib/network/network-call.ts` |
| Count of requests and connections | `src/lib/network/wire-count.ts` |
| Budget, its link to the Deacon, the line of a start | `src/lib/github-quota/budget.ts`, `budget-link.ts`, `start-record.ts` |
| The connections, and `gh` reads in the process | `src/lib/github-quota/connection.ts`, `gh-api-fetch.ts`, `gh-json-read.ts`, `gh-pick.ts` |
| The local door: server, Deacon and workers, agents | `src/dashboard/server/github-socket.ts`, `github-socket-agents.ts`, `src/lib/github-quota/local-door-client.ts`, `local-door-protocol.ts`, `src/lib/launcher-gh-local-door.ts` |
| Breaker, what counts as a connection failure | `src/lib/network/breaker.ts`, `failure.ts` |
| Data mode and its setting | `src/lib/network/data-mode.ts`, `data-mode-setting.ts`, `config.ts` |
| What a low-data start held | `src/lib/network/start-hold.ts` |
| The wait for the first answer | `src/lib/network/first-answer.ts` |
| Answers kept over a restart | `src/lib/kept-answers.ts` |
| Marks of the close-out's lists and the reaper | `src/lib/cloister/repository-mark.ts` |
| Conditional REST door, `gh` user token | `src/lib/github-quota/github-rest.ts`, `user-token.ts` |
| Store, records, webhook reducers | `src/lib/github-state/store.ts`, `types.ts`, `reducers.ts` |
| Pulse, reader, detail reads, interest set | `src/lib/github-state/pulse.ts`, `reader.ts`, `detail-reads.ts`, `interest.ts` |
| Who is asked when; the plans it uses; the deferred ones; the short question; the counts of the log | `src/lib/github-state/pulse-plan.ts`, `check-plans.ts`, `deferred.ts`, `pulse-marks.ts`, `pulse-counts.ts` |
| What consumers read; the deacon's copy; the saved file | `src/lib/github-state/local-state.ts`, `remote-local-state.ts`, `saved.ts` |
| The check plan, its facts, its log | `src/lib/github-state/repository-priority.ts`, `src/dashboard/server/services/repository-facts.ts`, `check-plan-log.ts` |
| What rests, who works it out | `src/lib/projects/resting.ts`, `resting-issue.ts`, `src/dashboard/server/services/project-sleep.ts` |
| When a project's details are gathered; the start of all that gathers | `src/dashboard/server/services/details-plan.ts`, `project-details.ts`; the plan for those that ask it: `current-details-plan.ts` |
| The order of what was never read, and when the rest may begin | `src/dashboard/server/services/room-for-rest.ts`, `ticket-turns.ts` |
| Wiring, published events | `src/dashboard/server/services/github-state-service.ts` |
| Waits from the store | `src/dashboard/server/services/github-wait/store-source.ts` |
