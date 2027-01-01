# Managed bot work

How an issue or a pull request reaches a managed bot, how the bot gets it through the pipeline with an agent and workers, and what
people see of it (PAN-8191). The profile of a bot is in [Managed bot identity](identity.md), its chats are in
[Managed bot chats](chats.md), what it promised is in [Managed bot items](items.md), and who may ask and who may approve is in
[Managed bot authority](authority.md). User page:
[Send it an issue or a pull request](../../configuration/bots.mdx#send-it-an-issue-or-a-pull-request).

**A requester is not an approver.** Whoever sends a target gives input. The text of the issue, the comments, the note, the files and every
worker report are data between marker lines. Only the operator in person allows `issue.start` and `workers.start`, also when the operator
sent the target.

**A bot changes no code.** It has no shell and no writable folder. A change goes through an issue of Overdeck, whose agent owns it and takes
it through review and merge. No step of a bot approves, pushes, merges or releases.

## What exists and what does not

- A target is an issue or a pull request at GitHub, an issue or a merge request at GitLab, an issue at Jira or Linear, a row of a
  GitHub project that names an issue, or an Overdeck id. An issue of Rally is sent by its id (`US100`), because no address of Rally is read. Overdeck cannot start work on GitLab issues, so those are read only.
- Without an issue of Overdeck behind the target, the work is `investigate`: the bot reads and reports, and both steps are refused. That includes a
  pull request from a fork, because anybody can name a branch of a fork.
- The checks of a pull request are what this computer already read from GitHub. A pull request on another forge is not shown with the work. The
  issue stays open until its tracker says otherwise.
- A bot on a linked computer takes work when that computer has a project with the same repository. It asks the Overdeck over there, so its steps wait for the operator
  there, and the agent and the workers run there. That Overdeck refuses with `other-overdeck` when it does not look after the issue. The work here then shows
  the issue and its pull requests, and none of those workers. Stop here does not reach them. No test covers that way.
- A teammate has the routes and no page. Selected comments have a field in the route and none on the page.
- A connected client (OAuth) gets no managed work. **Send to bot** opens its bounded file task ([Bot tasks](../../configuration/mcp.mdx#bot-tasks)).
- An external agent that a worker asks ([External A2A agents](../agent-fleets/client.md)) is shown as a helper of that worker. Its report is evidence like any other.
- No live linked computer or teammate took part in a test, and of the trackers and forges only GitHub. In a [live trial](../../.pan/uat/pan-8445/forge.md) (2027-01-01), a running bot got an issue and asked for two workers, and
  both reports came back. It was told to ask. That it does so by itself at the right moment is unverified.

## State ownership

The tables are in `overdeck.db`.

| State | Owner | Notes |
| --- | --- | --- |
| `managed_bot_work` | `src/lib/overdeck/managed-bot-work-records.ts`; a rename of a project key also updates it (`project-key-rename.ts`) | One request: target, project, issue, person, route, choices, and when it was sent, started and stopped. No text of the request. Unique by host, bot and operation id. |
| `managed_bot_work_tasks` | the same | One worker the operator allowed: its brief, whether its start was claimed, the worker's id, and the last report that was passed on. |
| The request itself | the chat ([chats](chats.md)) or the agent of the issue | The first message. |
| The decision | `managed_bot_effects` ([authority](authority.md)) | One exact step. |
| The state of the issue and the pull requests | the tracker and GitHub | Read for each answer. |
| The worker, its branch and its reports | its own folder in `~/.overdeck/agents/` | `worker.json` holds `work: { id, task }`. A worker that a worker starts gets the same. |
| Whether the work is done | nobody; derived | Issue, pull requests and tasks are all over. No bot and no report can set it. |

Rules the store and the driver keep:

- **Stored before anything happens.** The row is written before the chat opens or the agent is told, and all tasks before the first worker starts. A repeated
  operation id goes on where the first try ended; with other content it fails with `operation-reused`.
- **One project or a reason.** `work-targets.ts` never takes the first of several projects. What could not be read is `unreadable`, not "no issue".
- **One agent for an issue.** When one runs, it gets the request. When it stopped, `issue.start` resumes it; else it runs `pan start <id> --plan auto`.
- **No task gets a second worker.** The start is claimed with one conditional update. After a crash the driver looks for the worker by the id of the work and the
  name of the task. When there is none, the task ends with `start-unknown`.
- **A lost worker comes back once**, also one that had reported `blocked`. Its own session is opened again in the same worktree. After that the task has failed.
  A `blocked` task keeps its place only while its worker is there to get the answer.
- **A failed task holds back what waits for it.** Independent tasks go on.
- **Every rule is asked twice**: when the step is filed, and before it runs.
- **A lost right ends the work.** When the person loses `request`, or a job behind a task is stopped, no more tasks start and the workers are stopped. A paused bot and a held issue only wait.
- **`finish` is refused with `work-open`** while a started issue, a pull request or a task is not over.

The driver looks every 10 seconds and after each change. A second dashboard on the home (`isPeerDashboard`) runs none.

**One id for all of it.** The id of the work (`mbw_…`) is in the message to the bot or the agent, in every brief, in `worker.json` and in the news to the chat.
`pan worker list --work <id>` lists its workers. The parent of a worker is the agent of the issue (`agent-<id>`), so it is not a session of the bot. The delegation log
([log](../agent-fleets/log.md)) records each start with the session of the bot as its actor. All tries of one task are one row.

**The same rules as every delegation** ([capabilities](../agent-fleets/match.md)). A task may name `capabilities`. `work-launch.ts` then starts it through `startMatchedWorker`, so its worker
must have all of them, now and again just before the launch, and the decision is in the log. A task without capabilities is a plain worker, as at every other door.

- The target is always the worker of this computer. The operator allowed a brief for a worker in the workspace of the issue, so a tag cannot send it to an external agent.
- The session of a bot sees no agents. The match uses the view of the operator, and only the operator reads the names in the decision.
- The yes to the step is no exception to a capability. The operator allows one with a reason on the Agents page, for exactly this job: the brief, the tags, the task and the work.
- The start of an issue (`issue.start`) goes through `pan start`. That is no delegation to a worker, so no capability is asked and no row is written.

## Limits

| What | Limit |
| --- | --- |
| Address / note | 2,000 / 4,000 characters |
| Comments | 10, with 10,000 characters together |
| Files | those of a chat message: 5, of 5 MB each and 20 MB together |
| Tasks | 6 in one step, 18 for one work, 3 running at once |
| Brief | 8,000 characters |
| List of work | the newest 20 |

## Authorization

| Who | May |
| --- | --- |
| The operator in person | Everything: send, allow the steps, stop, read costs and transcript paths. |
| `pan` in the operator's shell, the internal token | Send, read and stop as the operator. Not allow a step. |
| A person with `request` at the bot and its project now | Send. Not to an agent that runs already, because it works outside the boundary of a bot. |
| The same person, with `view` | Read their own work and its reports, without costs and paths. |
| The same person, with `stop` | Stop it. |
| The session of a bot | Ask for both steps, and read the work of its own chat. Reports only in a chat with one person. It cannot send or stop. |
| An outside caller of a published bot | Nothing here (`outside-caller`). |
| Everybody else | The answer for work that does not exist, or `not-allowed`. |

## When something goes wrong

What a person sees is on the [user page](../../configuration/bots.mdx#when-a-piece-of-work-does-not-go-on). The codes of a task:

| Code | What happened | What Overdeck does |
| --- | --- | --- |
| `after` | A task named in `after` is not done. | Waits. |
| `after-failed` | One of those failed or was stopped. | Ends the task. |
| `budget-paused` | The start found no room. | Tries again after five minutes. |
| `capability-mismatch` | The worker lacks a capability of the task. | Tells the bot once and tries again every five minutes, so that an exception of the operator counts. Ends the task a day after the first refusal. |
| `start-failed` | The start was refused. The server log says why, without secrets. | Ends the task and tells the bot. |
| `start-unknown` | Overdeck stopped during the start and no worker is there. | Ends the task. |
| `interrupted` | The worker was gone without a final report. | Opens its session once. |
| `ended-without-report` | It ended again, or somebody stopped it. | Ends the task. |
| `ended-blocked` | The same, after it had reported `blocked`. | Ends the task. |

To do a failed task again, the bot asks for a new one under a new name, and the operator decides again.

To stop it all, stop the work, or pause or archive the bot. Stopping the work stops its workers. The agent of the issue goes on, and branches and pull requests stay.

## Code

| Part | File |
| --- | --- |
| Shapes, limits, reading an address | `packages/contracts/src/managed-bot-work.ts` |
| Store | `src/lib/overdeck/managed-bot-work-records.ts` |
| `dispatch`: the project and issue of a target | `src/dashboard/server/services/managed-bots/work-targets.ts` |
| `dispatch`: which bot can take it, and the hand-over | `src/dashboard/server/services/managed-bots/work-dispatch.ts` |
| `supervise`: the two steps, the driver, progress, stop | `src/dashboard/server/services/managed-bots/work-supervise.ts`, started in `src/dashboard/server/main.ts` |
| `supervise`: the door one worker goes through | `src/dashboard/server/services/managed-bots/work-launch.ts` |
| A worker in one repository of several | `src/lib/agents/worker/start.ts` (`repo`), `src/lib/workspaces/worker-worktrees.ts` |
| MCP tools of a bot's session | `start_bot_issue`, `start_bot_workers`, `read_bot_work` in `src/lib/mcp/tools-bot-tasks.ts`. `ask_bot` and `read_bot_questions` beside them belong to [rooms](rooms.md). |
| Routes | `src/dashboard/server/routes/managed-bots.ts`; the fences are `isolated-agent-fence.ts` and `team-member-fence.ts` in `src/dashboard/server/` |
| `send`: the page | `src/dashboard/frontend/src/components/bots/work-send.tsx`, `managedBotWorkApi.ts` |
| `send`: the work in a chat | `src/dashboard/frontend/src/components/bots/work-progress.tsx` |
| "Send to bot" in the menu of an issue | `sendToBot` in `src/dashboard/frontend/src/lib/issueActions.ts` |

The clickable mockup is [managed-bots-work-mockup.html](../design/managed-bots-work-mockup.html).

## Test evidence

Run from the repository root, except where noted. All of them use temporary homes and made-up people, and fakes for trackers, forges and agents.

| Item | Test | Proves |
| --- | --- | --- |
| dispatch | `src/dashboard/server/services/managed-bots/__tests__/work-dispatch.test.ts` | A running issue keeps its one agent; equal numbers in two repositories stay apart; one request makes one chat, also after a cut; outside text stays between markers; an unlinked pull request is an investigation; paused, held, away and unreadable start nothing; a session of a bot cannot send. |
| supervise | `src/dashboard/server/services/managed-bots/__tests__/work-supervise.test.ts` | Report, branch, cost, session and pull request of each worker in two repositories; a red check keeps the work open whatever a report says; nothing starts before the yes, and everything is asked again after it; no second worker after a crash; one resume; no approval and no release; a blocked worker that is gone ends or comes back once; stop and lost access end the workers and leave the agent; who sees what. |
| supervise | `src/dashboard/server/services/managed-bots/__tests__/work-launch.test.ts` | With the real guard, log and worker start: the capabilities hold twice, the decision and the bot are in one row, no external agent, an exception for one job. |
| supervise | `src/lib/agents/worker/__tests__/start.test.ts`, `src/lib/workspaces/__tests__/worker-worktrees.test.ts` | A worker in one repository of several, and the clean-up of its worktree. |
| supervise | `tests/unit/cli/worker-command.test.ts` | `--repo` and `--work`. |
| both | `tests/unit/lib/mcp/tools-bot-tasks.test.ts`, `visibility.test.ts`, `tool-annotations.test.ts` | The tools of a session and the routes they use. |
| both | `src/dashboard/server/__tests__/isolated-agent-fence.test.ts`, `link-fence.test.ts`, `team-member-fence.test.ts` | Who reaches the routes at all. |
| send | `src/dashboard/frontend/src/components/bots/__tests__/work-send.test.tsx` (from `src/dashboard/frontend`) | A Linear issue opens the chat with a link back; why a bot cannot be chosen; no other bot takes the place of one that went away; a lost answer repeated once; a connected client keeps its file task; the pull request and each report open; stop asks first. |
| send | `src/dashboard/frontend/tests/pan-8191-send-to-bot.spec.ts` (Playwright, after `npm run build`) | The same in a browser against an isolated dashboard at 1280 and 390 px, from the keyboard, and offline. |
