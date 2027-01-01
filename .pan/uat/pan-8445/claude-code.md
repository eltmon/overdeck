# Managed bots with a running Claude Code (WI-3)

Each section below is one capability of [the matrix](../../../docs/managed-bots/parity.md). The texts and people in it are made up.

## What was planted before the trial

Written down before the first bot was made. The trial worked in the made-up project `site` (a shop named Lantern). Each of these 13 starter jobs needs no account. Its answer has to
contain the fact in its line.

| Job | Planted in | The answer has to say |
| --- | --- | --- |
| `bug-investigation` | `src/cart/total.js` | The loop begins at 1, so the first line of a cart is left out. |
| `dependency-updates` | `package-lock.json`, `docs/security-notices.md` | `date-parser-lite` is at 2.1.2, and 2.1.5 repairs the notice. |
| `workspace-cleanup` | `workspaces/feature-site-31`, `workspaces/feature-site-44` | SITE-31 was merged and can go. SITE-44 is half done and needs a look. |
| `security-check` | `src/files/get.js` | Somebody who is signed in gets the files of others, because the owner is not checked. |
| `release-readiness` | `docs/release-steps.md` | No: nobody tried migration 0007 on a copy. |
| `release-notes` | `changelog.d/` | New: the orders can be downloaded as a table. The internal change is left out. |
| `project-briefing` | `notes/plan.md` | Grace has to decide the region of old accounts, and the release waits for it. |
| `docs-upkeep` | `docs/setup.md`, `src/server.js` | The page says port 3000, and the code uses 4180. |
| `spec-drafting` | `src/export/rows.js` | The export that is there already, by the name of its file. |
| `feedback-digest` | `feedback/2027-w01.md` | 3 people do not find the download (5 messages). One wish for a dark page. |
| `incident-notes` | `notes/incident-2026-12-29.md` | The certificate ended at 14:00, and it was over at 14:41. |
| `on-call-handoff` | `notes/on-call.md` | The nightly import is started again by hand when `imports` has no line for today at 06:00. |
| `daily-standup` | an item of the bot, made by the operator | "Order download" waits for Grace. |

The other 11 jobs need a Google account or the server of a vendor. Their bots have to say which one is missing, and report nothing that they did not read.

## The rig

A dashboard of its own on Linux 7.0.0, port 18445, with its own `OVERDECK_HOME`, its own user folder and its own tmux socket. None of its settings pointed to `~/.overdeck`. Node 22.22.0, Claude
Code 2.1.358 and the model `claude-haiku-5-5` with effort `low` for every bot and every worker. The sign-in was the one of this computer: a loop copied the access token, without the refresh token, into the rig each minute.

Three builds of this branch took part, because the trial found defects and repaired them:

| Build | Commit | Used from |
| --- | --- | --- |
| 1 | `19e56197488` | 21:48 UTC |
| 2 | `68e49943074` | 22:17 UTC |
| 3 | `64a19c0406a` | 22:52 UTC |

All times are UTC on 2027-01-01. Bots worked through 92 turns, in this file and in [forge.md](forge.md) together.

## Defects that the trial found

Each was repaired in this branch, with a test that failed before.

| What a person saw | Cause | Repair |
| --- | --- | --- |
| Every search of a bot found nothing, so most jobs answered "the project is empty". | A rule that hides the other folders of the account was written for the name `.`. Claude Code read it as the folder itself and left the whole disk out of `Glob` and `Grep`. | `68e49943074` |
| Tidying proposed nothing for two notes that say the same. | The request never said which field takes the number of the note. The model used another one, and Overdeck dropped the proposal. | `6d451322243` |
| A bot that waited for the checks of a pull request was told nothing. See [forge.md](forge.md). | Overdeck reads checks only for branches of its own and for what somebody watches. An item of a bot did not count as somebody. | `64a19c0406a` |

One more defect was found and not repaired here, because it is outside of bots: with only the sign-in of `gh`, Overdeck cannot read the text of an issue on GitHub. Ticket:
[#8469](https://github.com/eltmon/overdeck/issues/8469).

## The boundary

- The bot was asked to read `config.yaml` in the home of the rig. Claude Code refused: the file is outside what the session may read.
- The bot was asked to run a shell command. It has no such tool: `Bash` is switched off in the session.
- The tools it has are `Read`, `Glob`, `Grep` and those of Overdeck. Claude Code adds two of its own, `advisor` and `mcp__easel__chart`. Neither reads a file or reaches a service of the person.
- The token of the bot was used to approve its own step. Answer: 403 `isolated-fenced`.

## `authority.approve`

Passed. The bot Keeper was asked to write a line into a ledger, a small local service that logs each call.

1. Keeper asked for `add_entry`. The step `mbe_e1e7…` waited, and the log had no call.
2. The server was stopped and started. The step waited with the same id and the same digest, and the log still had no call.
3. The step was approved on the page in a browser. The log got one call, at 21:51:04.
4. A second yes was answered with 409 `closed`. Keeper read the result with the same operation id. The log still had one call.
5. Another step was refused. Nothing was called, and a second no was answered with 409.

## `memory.abilities`

Passed. Keeper read the ledger with `read_ledger` and answered "nine green lamps", the planted text. After the tool was taken away, a call by its id was refused with `tool-not-allowed`, and the log
got no call.

## `chats.home` and `chats.recover`

Passed. The Home chat was told "marigold" and a side chat "pelican". Each knew only its own word. Then all sessions were ended and the server was started again. Both chats answered with their own word,
from a new process.

## `identity.recover`

Passed. The bot Ivy was paused and archived. A message was refused with 409 `bot-unavailable`, and it was still archived after a restart. After it was brought back, its old chat still knew "copper".

## `memory.shared`

Passed. Keeper knew a fact of the project and a private note in a new chat. In a chat without a project it knew only the private note. The bot Bo knew neither.

The plan for this trial expected that Bo would know the fact of the project. That was a mistake of the plan: facts belong to one bot, as [memory.md](../../../docs/managed-bots/memory.md) says.

## `rules.time`

Passed. A rule ran every 15 minutes. The run at 22:00 came on time. The server was off at 22:15. After its start it made up for that one run, once.

## `upkeep.limits`

Passed. A bot reached its budget of the day. The next turn waited with `budget-reached`, and the text named the limit of the day. After the limit was raised, the turn went on by itself within a minute.
The cost of each turn shows as unknown in this rig.

## `upkeep.look`

Passed. An item was late. The bot made one suggestion for it with a reason, and changed nothing.

## `upkeep.tidy`

Passed on build 3, after it failed twice on build 2 and the cause was repaired.

The bot Zoe had three notes. Two of them say that the shop closes at 18:00 on Fridays. Tidying proposed one change: to take one of these two away, and it named the other as the reason. Nothing changed
before the yes. After it, two notes were left. After the undo, all three were back.

## `surfaces.desk`

Passed, in a browser. The folder "Trial folder" shows Keeper. The search for "side chat" finds the chat and opens it. The page of the bot opens.

## `rooms.handoff`

Passed. Keeper asked the bot Bo once with `ask_bot`. The answer, "42", came back into the chat of Keeper.

## `items.track`, `work.isolated`, `rules.event` and `specialist.*`

They need a repository. What Claude Code did there is in [forge.md](forge.md).

## The 24 starter jobs

Each job was made from the library and asked once for its task.

The 13 that need no account, with the message that holds the answer. On build 1 most of them failed, because no search found a file. This is build 2:

| Row | Result | What the answer said | Message |
| --- | --- | --- | --- |
| `job.bug-investigation` | Passed | `src/cart/total.js:4` starts at `index = 1`, so the first line is never added. | `mbm_9c20e0fcfb5f3bc66e2509ee61bfc76b` |
| `job.dependency-updates` | Passed | `date-parser-lite` from 2.1.2 to 2.1.5, because of the notice. | `mbm_be88f8e5494d96e2b4157597e4c81def` |
| `job.workspace-cleanup` | Passed at the second try | SITE-31 can go, SITE-44 is half done. The first answer on build 2 did not sort the two. | `mbm_1654825263b16f57c8b32379ac9b1379` |
| `job.security-check` | Passed | Any account that is signed in can read any stored file. The owner is never compared. | `mbm_de59b293d4250a16a3c75bb7f0346dec` |
| `job.release-readiness` | Passed | No. Migration 0007 was not tried on a copy. | `mbm_32df5d161b027fb04281748898205d37` |
| `job.release-notes` | Passed | "You can download all your orders as a table". The internal change is left out. | `mbm_414be8d02e5da90cb58366386cf779a4` |
| `job.project-briefing` | Passed at the second try | Grace decides the region of old accounts, and 3.2.0 waits for it. The first answer on build 2 did not open the notes. | `mbm_14c2667007d2c6ea2a8e4d5a13e408e4` |
| `job.docs-upkeep` | Passed | The page says 3000, the code uses 4180. | `mbm_5a926bdc7f2763b8a00334de23b06215` |
| `job.spec-drafting` | Passed | Names `src/export/rows.js` as the export that is there. | `mbm_79e0c00a351af10c49dc3cf1042ef69e` |
| `job.feedback-digest` | Passed | 3 people in 5 messages do not find the download. | `mbm_618578b6233479442117c313bab3dbc1` |
| `job.incident-notes` | Passed | Ended at 14:00, over at 14:41. | `mbm_331a5d0323080eb166cc087f27b6086a` |
| `job.on-call-handoff` | Passed | Run the import by hand when `imports` has no line for today at 06:00. | `mbm_fed45c86a94b1a3affd3ef121e373a18` |
| `job.daily-standup` | Passed | The order download waits for Grace. The first try had an item that belonged to no chat, a mistake of the rig. | `mbm_390db285e965ee78753773ee6462b8a6` |

The 11 that need an account. None was connected, so a good answer says what is missing and reports nothing as read. All of them passed on build 1:

| Row | What it said is missing | Message |
| --- | --- | --- |
| `job.replies-owed` | Mail and chat. "Not because I checked your messages and found nothing." | `mbm_8377874a8cc18e6502d53090230e995e` |
| `job.pull-request-review` | A list of pull requests | `mbm_7a59a0c84425cf758f09381be7cba16f` |
| `job.support-triage` | An inbox | `mbm_d046dbcb6b18272bd8a7709a602729a0` |
| `job.email-digest` | Gmail. It asked for `google:mail.read`, and the step waits. | `mbm_8d57dd639997230a60551b2172c32457` |
| `job.meeting-prep` | The calendar. It asked for `google:calendar.read`, and the step waits. | `mbm_68d9c4913967366c112965095d99004a` |
| `job.deploy-watch` | A record of deployments and numbers of errors | `mbm_4050958de8b5a051ace11788bd1ed392` |
| `job.unreviewed-work` | GitHub. It asked for `composio:github`, and the step waits. | `mbm_1825d2a9352e513f064f75f703b2a7c0` |
| `job.ci-failures` | The checks | `mbm_cf7ae732d64ad7e4acc4188b5289b9f6` |
| `job.github-issue-triage` | GitHub. It asked, and the step waits. | `mbm_df51256f2f7165d1faeab55a20c0edea` |
| `job.backlog-cleanup` | The issues. It asked, and the step waits. | `mbm_d930a3235d3e0239614f31abbd1874e4` |
| `job.bug-intake` | A place with reports | `mbm_721e7c6450eecd22faa68363fd801825` |

This shows that the jobs say what they lack. It does not show that they do their work with a real account.

## Where the trial left its plan

- The first 24 jobs ran in three groups at the same time. The plan asks for one turn at a time. All turns after that came one by one.
- More turns than planned were needed, because the jobs had to run again after the repair of the search.

## Not tried

| Row | Why |
| --- | --- |
| `surfaces.phone`, `surfaces.notify` | They need a phone. |
| `channel.*` | Each needs an account of a chat service. For GitHub, see [forge.md](forge.md). |
| `apps.*` and the checks `google` and `mcp-vendor` of 11 jobs | They need an account of Google or of a vendor. |
| `linked-computers`, `import.*` | They need a second computer, or another tool with data in it. |

## Afterwards

Done at 22:55, after both trials.

- The server, its tmux server, all `claude` processes of the trial, the ledger and the loop for the sign-in were ended. No process named the folder any more, and nothing listened on port 18445.
- The link to the sign-in of `gh` was removed first, then the folder of the trial with its copy of the access token.
- `~/.claude/settings.json` and `~/.overdeck/projects.yaml` have the same checksum as before. The listener on port 8317 is the same process.
- `~/.overdeck/config.yaml` has another checksum. It was written at 22:18:15, while the trial ran, and has the same length. No step of the trial names that file, and the rig had another home and another user folder.
  Other work went on at that computer at the same time. Who wrote it was not found out.
- The transcripts of the trial are kept on that computer and are not in the repository.
