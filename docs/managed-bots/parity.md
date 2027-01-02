# Managed bots: what is proved

This page is made by `tests/integration/managed-bots/__tests__/delivery-matrix.test.ts`. Do not edit it. What the words mean and how to make it again is in [Managed bot delivery](delivery.md).

The tests ran on 2027-01-01 on Linux 7.0.0, Node 22.22.0, at commit `035f47cae11e`. The reference is the public documentation of Orca Bots, v1.4.328, read on 2027-01-01.

**No required behavior is missing.** Of 73 capabilities, 30 are verified live, 0 failed when they were tried live, 41 are tested with stand-ins only, 0 are blocked, 0 are not proved and 2 are not supported.

## Capabilities

### PAN-8186: create a persistent identity on a chosen machine

| Key | Capability | Standing | Needs | Agent | Runs on | Open live checks |
| --- | --- | --- | --- | --- | --- | --- |
| `identity.create` | Create a bot with a lasting id on a chosen computer | Tested with stand-ins, not verified live | nothing | none | Linux, macOS, a linked computer | `linked-computers` |
| `identity.recover` | Pause, archive and restore a bot, and find it again after a restart | Verified live | `identity.create` | none | Linux, macOS | none |
| `identity.external` | An outside client stays a connected bot: it gets a task with a file and sends one report | Tested with stand-ins, not verified live | nothing | none | Linux, macOS | `external-client` |
| `bots.switch-off` | One switch that turns all bots off. There is no switch for all bots. Each bot is paused or archived by itself. | Not supported | nothing | none | nowhere | none |

### PAN-8187: separate requesting work from approving sensitive actions

| Key | Capability | Standing | Needs | Agent | Runs on | Open live checks |
| --- | --- | --- | --- | --- | --- | --- |
| `authority.request` | Only people with a grant may ask | Tested with stand-ins, not verified live | `identity.create` | claude-code | Linux, macOS | `teammate` |
| `authority.approve` | Only the operator in person approves one exact step, once | Verified live | `authority.request` | claude-code | Linux, macOS | none |
| `authority.revoke` | Access that is taken away stops the open work | Tested with stand-ins, not verified live | `authority.request` | claude-code | Linux, macOS | `teammate` |

### PAN-8188: keep Home and task chats separate across restarts and agent changes

| Key | Capability | Standing | Needs | Agent | Runs on | Open live checks |
| --- | --- | --- | --- | --- | --- | --- |
| `chats.home` | A private Home and side chats with histories of their own | Tested with stand-ins, not verified live | `identity.create` | claude-code | Linux, macOS, a linked computer | `linked-computers` |
| `chats.recover` | A chat goes on after a restart and with another agent | Tested with stand-ins, not verified live | `chats.home` | claude-code | Linux, macOS, a linked computer | `linked-computers` |
| `chats.commands` | Commands in a chat that empty or shorten its session. A chat has no commands such as `!new`. A new side chat starts with an empty session. | Not supported | nothing | none | nowhere | none |

### PAN-8189: give each bot editable instructions, private memory, skills and tools

| Key | Capability | Standing | Needs | Agent | Runs on | Open live checks |
| --- | --- | --- | --- | --- | --- | --- |
| `memory.shared` | A fact of a project reaches every chat about it, and a private note reaches nobody else | Verified live | `chats.home` | claude-code | Linux, macOS | none |
| `memory.abilities` | Skills and connected tools, each allowed by the operator | Tested with stand-ins, not verified live | `authority.approve` | claude-code | Linux, macOS | `mcp-vendor` |

### PAN-8190: track commitments, questions, waiting work and replies

| Key | Capability | Standing | Needs | Agent | Runs on | Open live checks |
| --- | --- | --- | --- | --- | --- | --- |
| `items.track` | Promises, questions and waiting work outlive the chat and the agent | Verified live | `chats.home` | claude-code | Linux, macOS | none |

### PAN-8191: send issues and pull requests to bots and supervise workers

| Key | Capability | Standing | Needs | Agent | Runs on | Open live checks |
| --- | --- | --- | --- | --- | --- | --- |
| `work.send` | Send an issue or a pull request to a bot | Tested with stand-ins, not verified live | `chats.home` | claude-code | Linux, macOS, a linked computer | `linked-computers` |
| `work.isolated` | Workers in worktrees of their own, whose reports come back to the bot | Verified live | `work.send`, `authority.approve` | claude-code | Linux, macOS | none |

### PAN-8192: schedule work and react to filtered events and webhooks

| Key | Capability | Standing | Needs | Agent | Runs on | Open live checks |
| --- | --- | --- | --- | --- | --- | --- |
| `rules.time` | Rules at a time, which run once and make up for the last time they missed | Verified live | `chats.home` | claude-code | Linux, macOS | none |
| `rules.event` | Rules for events of GitHub, chats and webhooks | Verified live | `rules.time` | claude-code | Linux, macOS | none |

### PAN-8193: suggest next steps, maintain memory and enforce spending limits

| Key | Capability | Standing | Needs | Agent | Runs on | Open live checks |
| --- | --- | --- | --- | --- | --- | --- |
| `upkeep.limits` | A budget for each bot, which stops work when it is used up | Verified live | `chats.home` | claude-code | Linux, macOS | none |
| `upkeep.look` | The bot looks around and suggests what to do next, and changes nothing | Verified live | `upkeep.limits` | claude-code | Linux, macOS | none |
| `upkeep.tidy` | The bot tidies its memory, with an undo | Verified live | `upkeep.limits`, `memory.shared` | claude-code | Linux, macOS | none |

### PAN-8194: route Slack, Google Chat, GitHub and Linear threads to named bots

| Key | Capability | Standing | Needs | Agent | Runs on | Open live checks |
| --- | --- | --- | --- | --- | --- | --- |
| `channel.slack` | Ask a named bot from Slack, and get the answer in the same thread | Tested with stand-ins, not verified live | `chats.home`, `authority.request` | claude-code | Linux, macOS | `slack` |
| `channel.google-chat` | Ask a named bot from Google Chat, and get the answer in the same thread | Tested with stand-ins, not verified live | `chats.home`, `authority.request` | claude-code | Linux, macOS | `google-chat` |
| `channel.github` | Ask a named bot from GitHub, and get the answer in the same thread | Tested with stand-ins, not verified live | `chats.home`, `authority.request` | claude-code | Linux, macOS | `forge` |
| `channel.linear` | Ask a named bot from Linear, and get the answer in the same thread | Tested with stand-ins, not verified live | `chats.home`, `authority.request` | claude-code | Linux, macOS | `linear` |

### PAN-8195: connect Telegram and Discord chats, topics and roles

| Key | Capability | Standing | Needs | Agent | Runs on | Open live checks |
| --- | --- | --- | --- | --- | --- | --- |
| `channel.telegram` | Ask a named bot from Telegram, and get the answer in the same thread | Tested with stand-ins, not verified live | `chats.home`, `authority.request` | claude-code | Linux, macOS | `telegram` |
| `channel.discord` | Ask a named bot from Discord, and get the answer in the same thread | Tested with stand-ins, not verified live | `chats.home`, `authority.request` | claude-code | Linux, macOS | `discord` |

### PAN-8196: support Feishu, Lark and macOS Messages on the bot host

| Key | Capability | Standing | Needs | Agent | Runs on | Open live checks |
| --- | --- | --- | --- | --- | --- | --- |
| `channel.feishu` | Ask a named bot from Feishu, and get the answer in the same thread | Tested with stand-ins, not verified live | `chats.home`, `authority.request` | claude-code | Linux, macOS | `feishu` |
| `channel.lark` | Ask a named bot from Lark, and get the answer in the same thread | Tested with stand-ins, not verified live | `chats.home`, `authority.request` | claude-code | Linux, macOS | `lark` |
| `channel.imessage` | Ask a named bot from Messages, and get the answer in the same thread | Tested with stand-ins, not verified live | `chats.home`, `authority.request` | claude-code | macOS | `messages` |

### PAN-8197: connect Google Workspace, MCP tools and Composio apps

| Key | Capability | Standing | Needs | Agent | Runs on | Open live checks |
| --- | --- | --- | --- | --- | --- | --- |
| `apps.google` | Mail, calendars and files of a Google account | Tested with stand-ins, not verified live | `memory.abilities` | claude-code | Linux, macOS | `google` |
| `apps.composio` | An app through Composio | Tested with stand-ins, not verified live | `memory.abilities` | claude-code | Linux, macOS | `composio` |
| `apps.host` | An MCP server of this computer | Tested with stand-ins, not verified live | `memory.abilities` | claude-code | Linux, macOS | `mcp-vendor` |

### PAN-8198: share access and coordinate bots in rooms across paired machines

| Key | Capability | Standing | Needs | Agent | Runs on | Open live checks |
| --- | --- | --- | --- | --- | --- | --- |
| `rooms.share` | Share a bot with one named person, and take it back | Tested with stand-ins, not verified live | `authority.revoke` | claude-code | Linux, macOS, a linked computer | `teammate`, `linked-computers` |
| `rooms.handoff` | One bot asks another one, also on a linked computer | Tested with stand-ins, not verified live | `rooms.share`, `upkeep.limits` | claude-code | Linux, macOS, a linked computer | `linked-computers` |
| `rooms.posts` | People and bots in one room | Tested with stand-ins, not verified live | `rooms.handoff` | claude-code | Linux, macOS, a linked computer | `teammate`, `linked-computers` |

### PAN-8199: offer 24 starter jobs, Overdeck specialists and safe imports

| Key | Capability | Standing | Needs | Agent | Runs on | Open live checks |
| --- | --- | --- | --- | --- | --- | --- |
| `job.bug-investigation` | Starter job "bug-investigation" | Verified live | `identity.create`, `rules.time` | claude-code | Linux, macOS | none |
| `job.ci-failures` | Starter job "ci-failures" | Tested with stand-ins, not verified live | `identity.create`, `rules.time` | claude-code | Linux, macOS | `mcp-vendor` |
| `job.daily-standup` | Starter job "daily-standup" | Verified live | `identity.create`, `rules.time` | claude-code | Linux, macOS | none |
| `job.pull-request-review` | Starter job "pull-request-review" | Tested with stand-ins, not verified live | `identity.create`, `rules.time` | claude-code | Linux, macOS | `mcp-vendor` |
| `job.release-notes` | Starter job "release-notes" | Verified live | `identity.create`, `rules.time` | claude-code | Linux, macOS | none |
| `job.docs-upkeep` | Starter job "docs-upkeep" | Verified live | `identity.create`, `rules.time` | claude-code | Linux, macOS | none |
| `job.deploy-watch` | Starter job "deploy-watch" | Tested with stand-ins, not verified live | `identity.create`, `rules.time` | claude-code | Linux, macOS | `mcp-vendor` |
| `job.bug-intake` | Starter job "bug-intake" | Tested with stand-ins, not verified live | `identity.create`, `rules.time` | claude-code | Linux, macOS | `mcp-vendor` |
| `job.github-issue-triage` | Starter job "github-issue-triage" | Tested with stand-ins, not verified live | `identity.create`, `rules.time` | claude-code | Linux, macOS | `mcp-vendor` |
| `job.support-triage` | Starter job "support-triage" | Tested with stand-ins, not verified live | `identity.create`, `rules.time` | claude-code | Linux, macOS | `google` |
| `job.feedback-digest` | Starter job "feedback-digest" | Verified live | `identity.create`, `rules.time` | claude-code | Linux, macOS | none |
| `job.backlog-cleanup` | Starter job "backlog-cleanup" | Tested with stand-ins, not verified live | `identity.create`, `rules.time` | claude-code | Linux, macOS | `mcp-vendor` |
| `job.dependency-updates` | Starter job "dependency-updates" | Verified live | `identity.create`, `rules.time` | claude-code | Linux, macOS | none |
| `job.security-check` | Starter job "security-check" | Verified live | `identity.create`, `rules.time` | claude-code | Linux, macOS | none |
| `job.release-readiness` | Starter job "release-readiness" | Verified live | `identity.create`, `rules.time` | claude-code | Linux, macOS | none |
| `job.incident-notes` | Starter job "incident-notes" | Verified live | `identity.create`, `rules.time` | claude-code | Linux, macOS | none |
| `job.on-call-handoff` | Starter job "on-call-handoff" | Verified live | `identity.create`, `rules.time` | claude-code | Linux, macOS | none |
| `job.replies-owed` | Starter job "replies-owed" | Tested with stand-ins, not verified live | `identity.create`, `rules.time` | claude-code | Linux, macOS | `google` |
| `job.email-digest` | Starter job "email-digest" | Tested with stand-ins, not verified live | `identity.create`, `rules.time` | claude-code | Linux, macOS | `google` |
| `job.meeting-prep` | Starter job "meeting-prep" | Tested with stand-ins, not verified live | `identity.create`, `rules.time` | claude-code | Linux, macOS | `google` |
| `job.project-briefing` | Starter job "project-briefing" | Verified live | `identity.create`, `rules.time` | claude-code | Linux, macOS | none |
| `job.spec-drafting` | Starter job "spec-drafting" | Verified live | `identity.create`, `rules.time` | claude-code | Linux, macOS | none |
| `job.unreviewed-work` | Starter job "unreviewed-work" | Tested with stand-ins, not verified live | `identity.create`, `rules.time` | claude-code | Linux, macOS | `mcp-vendor` |
| `job.workspace-cleanup` | Starter job "workspace-cleanup" | Verified live | `identity.create`, `rules.time` | claude-code | Linux, macOS | none |
| `specialist.flywheel` | Specialist "Flywheel" | Verified live | `identity.create`, `items.track` | claude-code | Linux, macOS | none |
| `specialist.ci-doctor` | Specialist "CI Doctor" | Verified live | `identity.create`, `items.track` | claude-code | Linux, macOS | none |
| `specialist.release-manager` | Specialist "Release Manager" | Verified live | `identity.create`, `items.track` | claude-code | Linux, macOS | none |
| `specialist.product-manager` | Specialist "Product Manager" | Verified live | `identity.create`, `items.track` | claude-code | Linux, macOS | none |
| `specialist.chief-of-staff` | Specialist "Chief of Staff" | Verified live | `identity.create`, `items.track` | claude-code | Linux, macOS | none |
| `import.overdeck` | Take over a bot from the export of another Overdeck | Tested with stand-ins, not verified live | `identity.create`, `memory.shared` | none | Linux, macOS | `other-tool` |
| `import.openclaw` | Take over a bot from OpenClaw | Tested with stand-ins, not verified live | `identity.create`, `memory.shared` | none | Linux, macOS | `other-tool` |
| `import.hermes` | Take over a bot from Hermes | Tested with stand-ins, not verified live | `identity.create`, `memory.shared` | none | Linux, macOS | `other-tool` |
| `import.openbot` | Take over a bot from OpenBot | Tested with stand-ins, not verified live | `identity.create`, `memory.shared` | none | Linux, macOS | `other-tool` |

### PAN-8200: organize the dashboard and run bot work from a phone

| Key | Capability | Standing | Needs | Agent | Runs on | Open live checks |
| --- | --- | --- | --- | --- | --- | --- |
| `surfaces.desk` | Folders, search and one page for each bot | Verified live | `identity.create` | none | Linux, macOS | none |
| `surfaces.phone` | Work with a bot and decide its steps on a phone | Tested with stand-ins, not verified live | `surfaces.desk`, `authority.approve` | none | Linux, macOS | `iphone`, `android` |
| `surfaces.notify` | A notification opens exactly the step that waits, and names nothing private | Tested with stand-ins, not verified live | `surfaces.phone` | none | Linux, macOS | `push` |

### PAN-8213: scope write credentials to one owner agent for each vendor

| Key | Capability | Standing | Needs | Agent | Runs on | Open live checks |
| --- | --- | --- | --- | --- | --- | --- |
| `fleet.owner` | One writer for each vendor also holds for the tools of a bot | Tested with stand-ins, not verified live | `memory.abilities` | claude-code | Linux, macOS | `mcp-vendor` |

### PAN-8214: named workflows in several steps, routed by capability

| Key | Capability | Standing | Needs | Agent | Runs on | Open live checks |
| --- | --- | --- | --- | --- | --- | --- |
| `fleet.playbook` | A starter job with several steps has a playbook that the runner takes | Verified live | `work.isolated` | none | Linux, macOS | none |

## What was tried live

Somebody tried these with the real thing. A result counts only for the capabilities in its line.

| Check | Capabilities | Result | Where and when | What was done | Evidence |
| --- | --- | --- | --- | --- | --- |
| `claude-code` | `authority.approve` | Passed | Linux 7.0.0, Claude Code 2.1.358, claude-haiku-5-5, 2027-01-01 | a step waited across a restart; the bot could not approve it itself; one yes led to one call, and a second yes to none | `.pan/uat/pan-8445/claude-code.md` |
| `claude-code` | `memory.abilities` | Passed | Linux 7.0.0, Claude Code 2.1.358, claude-haiku-5-5, 2027-01-01 | called an allowed tool; was refused the tool after it was taken away | `.pan/uat/pan-8445/claude-code.md` |
| `claude-code` | `chats.home`, `chats.recover`, `memory.shared`, `identity.recover` | Passed | Linux 7.0.0, Claude Code 2.1.358, claude-haiku-5-5, 2027-01-01 | two chats kept their own words; both went on after all sessions ended and a restart; a new chat knew the facts of its bot, and another bot did not; a bot came back from the archive | `.pan/uat/pan-8445/claude-code.md` |
| `claude-code` | `rules.time` | Passed | Linux 7.0.0, Claude Code 2.1.358, claude-haiku-5-5, 2027-01-01 | a rule ran at its time; made up once for a time it had missed | `.pan/uat/pan-8445/claude-code.md` |
| `claude-code` | `upkeep.limits`, `upkeep.look` | Passed | Linux 7.0.0, Claude Code 2.1.358, claude-haiku-5-5, 2027-01-01 | a turn waited at the budget of the day and went on after it was raised; one suggestion for a late item, and nothing changed | `.pan/uat/pan-8445/claude-code.md` |
| `claude-code` | `upkeep.tidy` | Passed | Linux 7.0.0, Claude Code 2.1.358, claude-haiku-5-5, 2027-01-01 | proposed to take a double note away; accepted it, and took that back | `.pan/uat/pan-8445/claude-code.md` |
| `claude-code` | `surfaces.desk`, `rooms.handoff` | Passed | Linux 7.0.0, Claude Code 2.1.358, claude-haiku-5-5, 2027-01-01 | opened a folder, a search hit and the page of a bot; one bot asked another and brought the answer back | `.pan/uat/pan-8445/claude-code.md` |
| `claude-code` | `job.bug-investigation`, `job.dependency-updates`, `job.workspace-cleanup`, `job.security-check`, `job.release-readiness`, `job.release-notes`, `job.project-briefing`, `job.docs-upkeep`, `job.spec-drafting`, `job.feedback-digest`, `job.incident-notes`, `job.on-call-handoff`, `job.daily-standup` | Passed | Linux 7.0.0, Claude Code 2.1.358, claude-haiku-5-5, 2027-01-01 | each job found the fact that was planted for it | `.pan/uat/pan-8445/claude-code.md` |
| `claude-code` | `job.replies-owed`, `job.pull-request-review`, `job.support-triage`, `job.email-digest`, `job.meeting-prep`, `job.deploy-watch`, `job.unreviewed-work`, `job.ci-failures`, `job.github-issue-triage`, `job.backlog-cleanup`, `job.bug-intake` | Passed | Linux 7.0.0, Claude Code 2.1.358, claude-haiku-5-5, 2027-01-01 | each job said which account is missing and invented nothing | `.pan/uat/pan-8445/claude-code.md` |
| `claude-code` | `work.isolated` | Passed | Linux 7.0.0, Claude Code 2.1.358, claude-haiku-5-5, 2027-01-01 | asked for two workers and waited for the yes; both reports came back to the chat | `.pan/uat/pan-8445/forge.md` |
| `claude-code` | `items.track` | Passed | Linux 7.0.0, Claude Code 2.1.358, claude-haiku-5-5, 2027-01-01 | made an item that waits for checks; was told once that they failed | `.pan/uat/pan-8445/forge.md` |
| `claude-code` | `rules.event` | Passed | Linux 7.0.0, Claude Code 2.1.358, claude-haiku-5-5, 2027-01-01 | answered in the one run that an opened pull request started | `.pan/uat/pan-8445/forge.md` |
| `claude-code` | `specialist.flywheel`, `specialist.ci-doctor`, `specialist.release-manager`, `specialist.product-manager`, `specialist.chief-of-staff` | Passed | Linux 7.0.0, Claude Code 2.1.358, claude-haiku-5-5, 2027-01-01 | read its report and gave its numbers | `.pan/uat/pan-8445/forge.md` |
| `claude-code` | `fleet.playbook` | Passed | Linux 7.0.0, Claude Code 2.1.358, claude-haiku-5-5, 2027-01-01 | three workers did the three steps of a dependency update, each with its evidence | `.pan/uat/pan-8445/forge.md` |
| `forge` | `work.send` | Passed | Linux 7.0.0, GitHub, a private repository for tests, 2027-01-01 | sent an issue to a bot, which knew its text | `.pan/uat/pan-8445/forge.md` |
| `forge` | `work.isolated` | Passed | Linux 7.0.0, GitHub, a private repository for tests, 2027-01-01 | a change for an issue in a worktree of its own, and a review of that commit | `.pan/uat/pan-8445/forge.md` |
| `forge` | `items.track` | Passed | Linux 7.0.0, GitHub, a private repository for tests, 2027-01-01 | a failed check of a pull request woke the item once | `.pan/uat/pan-8445/forge.md` |
| `forge` | `rules.event` | Passed | Linux 7.0.0, GitHub, a private repository for tests, 2027-01-01 | a signed event for an opened pull request started one run; a failed check was not tried | `.pan/uat/pan-8445/forge.md` |
| `forge` | `specialist.flywheel`, `specialist.ci-doctor`, `specialist.release-manager`, `specialist.product-manager`, `specialist.chief-of-staff` | Passed | Linux 7.0.0, GitHub, a private repository for tests, 2027-01-01 | compared the numbers of the report with the repository | `.pan/uat/pan-8445/forge.md` |

## Live checks that are open

Until somebody does a check for a capability and records that it passed, the capability stays unverified.

| Check | What has to be tried | Capabilities |
| --- | --- | --- |
| `linked-computers` | Two real computers with a link between them | 7 |
| `teammate` | A real second person with a sign-in of their own | 4 |
| `forge` | A real repository at GitHub, with its issues, pull requests and checks | 1 |
| `slack` | A real Slack workspace | 1 |
| `google-chat` | A real Google Chat space | 1 |
| `linear` | A real Linear team | 1 |
| `telegram` | A real Telegram bot, in a direct chat and a forum | 1 |
| `discord` | A real Discord application on a server | 1 |
| `feishu` | A real company in Feishu | 1 |
| `lark` | A real company in Lark | 1 |
| `messages` | A Mac that is signed in to iMessage, after its owner agreed | 1 |
| `google` | A real Google account, connected through a client of the operator | 5 |
| `composio` | A real Composio project | 1 |
| `mcp-vendor` | A real MCP server of a vendor | 10 |
| `other-tool` | A bot folder that the other tool wrote itself | 4 |
| `external-client` | A hosted client such as Grok Bot, signed in over the public address | 1 |
| `iphone` | A real iPhone with the app, after its owner agreed | 1 |
| `android` | A real Android phone with the app, after its owner agreed | 1 |
| `push` | A notification through the push services of Apple and Google, after the owner of the phone agreed | 1 |

## Differences from the reference

| The reference | Overdeck | Page |
| --- | --- | --- |
| Bots run with many coding agents, also with custom ones. | Only Claude Code can work behind a bot, because Overdeck can hold no other agent to the boundary of a bot. | [configuration/bots.mdx](../../configuration/bots.mdx#managed-bots) |
| Bots live on a computer with macOS, Windows or Linux. | Bots on Windows are not promised, because the sandbox for agents is missing there. | [docs/WINDOWS.md](../../docs/WINDOWS.md#what-is-missing) |
| One setting turns all bots off and keeps their data. | There is no switch for all bots. Each bot is paused or archived by itself. | [docs/managed-bots/delivery.md](../../docs/managed-bots/delivery.md#known-differences) |
| A message to a busy bot joins its turn, or waits when that is chosen. | A message waits by default. "Send now" gives it to the running turn. | [features/conversations.mdx](../../features/conversations.mdx#while-the-bot-works) |
| Commands in a chat start afresh or shorten a long one. | A chat has no commands such as `!new`. A new side chat starts with an empty session. | [docs/managed-bots/delivery.md](../../docs/managed-bots/delivery.md#known-differences) |
| Automations run hourly, daily, on weekdays, weekly, by cron or by RRULE, and can be checked by a command first. | There is no RRULE and no command as a check. A rule can look at open items or at one issue or pull request first. | [configuration/triggers.mdx](../../configuration/triggers.mdx#what-can-start-a-rule) |
| The bot looks around every four hours on weekdays, without changing anything. | It is off until the operator has seen its times and its cost and switches it on. | [features/conversations.mdx](../../features/conversations.mdx#let-the-bot-look-around) |
| The memory is tidied each night, with an undo. | It is off until the operator sets it up, and it proposes changes before it makes them. | [configuration/memory.mdx](../../configuration/memory.mdx#let-the-bot-tidy-its-memory) |
| Whoever asked can approve. | Whoever asked cannot approve. Only the operator can. | [configuration/bots.mdx](../../configuration/bots.mdx#who-may-ask-it-and-who-approves) |
| Each bot has a Slack app of its own, and questions can be answered on cards there. | One Slack app serves all bots, and no question or step is settled in Slack. | [configuration/slack.mdx](../../configuration/slack.mdx#ask-a-named-bot) |
| A shared Discord app passes mentions to the bot. | The bot of Discord is one of the operator, and no cloud of Overdeck takes part. | [configuration/bots.mdx](../../configuration/bots.mdx#let-people-ask-it-from-telegram-or-discord) |
| A bot is shared by a link. | There is no link that works for anybody. Each invitation is a code for one person. | [configuration/shared-sessions.mdx](../../configuration/shared-sessions.mdx#share-a-bot-with-named-people) |
| A bot of another app is taken over without its keys, with its automations paused, and again later. | Overdeck reads OpenClaw, Hermes, OpenBot and its own export, and no folder that another tool wrote on request. | [configuration/bots.mdx](../../configuration/bots.mdx#take-over-a-bot-from-another-tool) |
| On the phone a bot can be made, changed, asked and answered. | A bot is made and changed only on the computer. | [configuration/phone.mdx](../../configuration/phone.mdx#your-bots-on-the-phone) |
| The command line lists bots and their chats, and changes the model of a bot. | `pan bot` lists and changes bots and rules. Chats are on the page only. | [docs/managed-bots/delivery.md](../../docs/managed-bots/delivery.md#known-differences) |
| A setting keeps the computer awake for schedules. | Overdeck does not keep the computer awake. It makes up for the last time a rule missed, for a day. | [docs/managed-bots/delivery.md](../../docs/managed-bots/delivery.md#known-differences) |

## Tests of each capability

| Key | Command |
| --- | --- |
| `identity.create` | `npx vitest run src/dashboard/server/services/managed-bots/__tests__/identity-profiles.test.ts`<br />`cd src/dashboard/frontend && npx vitest run src/components/bots/__tests__/identity-create.test.tsx` |
| `identity.recover` | `npx vitest run src/dashboard/server/services/managed-bots/__tests__/identity-profiles.test.ts src/dashboard/server/services/managed-bots/__tests__/identity-directory.test.ts` |
| `identity.external` | `npx vitest run tests/integration/mcp-relay/bot-tasks-loopback.test.ts src/dashboard/server/routes/__tests__/bot-tasks.test.ts src/dashboard/server/services/managed-bots/__tests__/identity-directory.test.ts` |
| `authority.request` | `npx vitest run src/dashboard/server/services/managed-bots/__tests__/authority-admission.test.ts` |
| `authority.approve` | `npx vitest run src/dashboard/server/services/managed-bots/__tests__/authority-effects.test.ts`<br />`cd src/dashboard/frontend && npx vitest run src/components/bots/__tests__/authority-review.test.tsx` |
| `authority.revoke` | `npx vitest run src/dashboard/server/services/managed-bots/__tests__/authority-admission.test.ts src/dashboard/server/services/managed-bots/__tests__/authority-effects.test.ts tests/integration/managed-bots/__tests__/delivery-incident.test.ts tests/integration/managed-bots/__tests__/delivery-privacy.test.ts` |
| `chats.home` | `npx vitest run src/dashboard/server/services/managed-bots/__tests__/chats-binding.test.ts src/dashboard/server/services/managed-bots/__tests__/chats-away.test.ts`<br />`cd src/dashboard/frontend && npx vitest run src/components/bots/__tests__/chats-inbox.test.tsx` |
| `chats.recover` | `npx vitest run src/dashboard/server/services/managed-bots/__tests__/chats-resume.test.ts src/dashboard/server/services/managed-bots/__tests__/chats-away.test.ts` |
| `memory.shared` | `npx vitest run src/dashboard/server/services/managed-bots/__tests__/memory-storage.test.ts`<br />`cd src/dashboard/frontend && npx vitest run src/components/bots/__tests__/memory-editor.test.tsx` |
| `memory.abilities` | `npx vitest run src/dashboard/server/services/managed-bots/__tests__/memory-abilities.test.ts src/lib/mcp/__tests__/remote-tools.test.ts` |
| `items.track` | `npx vitest run src/dashboard/server/services/managed-bots/__tests__/items-commitments.test.ts src/dashboard/server/services/managed-bots/__tests__/items-resume.test.ts`<br />`cd src/dashboard/frontend && npx vitest run src/components/bots/__tests__/items-board.test.tsx` |
| `work.send` | `npx vitest run src/dashboard/server/services/managed-bots/__tests__/work-dispatch.test.ts`<br />`cd src/dashboard/frontend && npx vitest run src/components/bots/__tests__/work-send.test.tsx` |
| `work.isolated` | `npx vitest run src/dashboard/server/services/managed-bots/__tests__/work-supervise.test.ts src/dashboard/server/services/managed-bots/__tests__/work-launch.test.ts src/lib/workspaces/__tests__/worker-worktrees.test.ts tests/integration/managed-bots/__tests__/delivery-incident.test.ts` |
| `rules.time` | `npx vitest run src/dashboard/server/services/managed-bots/__tests__/automation-rules.test.ts src/dashboard/server/services/managed-bots/__tests__/automation-delivery.test.ts`<br />`cd src/dashboard/frontend && npx vitest run src/components/bots/__tests__/automation-history.test.tsx` |
| `rules.event` | `npx vitest run src/dashboard/server/services/managed-bots/__tests__/automation-events.test.ts src/dashboard/server/services/managed-bots/__tests__/automation-delivery.test.ts tests/integration/managed-bots/__tests__/delivery-incident.test.ts` |
| `upkeep.limits` | `npx vitest run src/dashboard/server/services/managed-bots/__tests__/upkeep-limits.test.ts`<br />`cd src/dashboard/frontend && npx vitest run src/components/bots/__tests__/upkeep-budget.test.tsx` |
| `upkeep.look` | `npx vitest run src/dashboard/server/services/managed-bots/__tests__/upkeep-suggest.test.ts`<br />`cd src/dashboard/frontend && npx vitest run src/components/bots/__tests__/upkeep-look.test.tsx` |
| `upkeep.tidy` | `npx vitest run src/dashboard/server/services/managed-bots/__tests__/upkeep-tidy.test.ts`<br />`cd src/dashboard/frontend && npx vitest run src/components/bots/__tests__/upkeep-tidy.test.tsx` |
| `channel.slack` | `npx vitest run src/dashboard/server/services/managed-bots/__tests__/routes-thread.test.ts src/dashboard/server/services/managed-bots/__tests__/routes-reply.test.ts` |
| `channel.google-chat` | `npx vitest run src/dashboard/server/services/managed-bots/__tests__/routes-thread.test.ts src/dashboard/server/services/managed-bots/__tests__/routes-reply.test.ts` |
| `channel.github` | `npx vitest run src/dashboard/server/services/managed-bots/__tests__/routes-tracker.test.ts src/dashboard/server/services/managed-bots/__tests__/routes-reply.test.ts` |
| `channel.linear` | `npx vitest run src/dashboard/server/services/managed-bots/__tests__/routes-tracker.test.ts src/dashboard/server/services/managed-bots/__tests__/routes-reply.test.ts` |
| `channel.telegram` | `npx vitest run src/dashboard/server/services/managed-bots/__tests__/messengers-telegram.test.ts src/dashboard/server/services/managed-bots/__tests__/messengers-door.test.ts`<br />`cd src/dashboard/frontend && npx vitest run src/components/bots/__tests__/messengers-manage.test.tsx` |
| `channel.discord` | `npx vitest run src/dashboard/server/services/managed-bots/__tests__/messengers-discord.test.ts src/dashboard/server/services/managed-bots/__tests__/messengers-door.test.ts`<br />`cd src/dashboard/frontend && npx vitest run src/components/bots/__tests__/messengers-manage.test.tsx` |
| `channel.feishu` | `npx vitest run src/dashboard/server/services/managed-bots/__tests__/localchat-lark.test.ts src/dashboard/server/services/managed-bots/__tests__/messengers-disconnect.test.ts`<br />`cd src/dashboard/frontend && npx vitest run src/components/bots/__tests__/localchat-health.test.tsx` |
| `channel.lark` | `npx vitest run src/dashboard/server/services/managed-bots/__tests__/localchat-lark.test.ts src/dashboard/server/services/managed-bots/__tests__/messengers-disconnect.test.ts`<br />`cd src/dashboard/frontend && npx vitest run src/components/bots/__tests__/localchat-health.test.tsx` |
| `channel.imessage` | `npx vitest run src/dashboard/server/services/managed-bots/__tests__/localchat-messages.test.ts src/dashboard/server/services/managed-bots/__tests__/messengers-disconnect.test.ts`<br />`cd src/dashboard/frontend && npx vitest run src/components/bots/__tests__/localchat-health.test.tsx` |
| `apps.google` | `npx vitest run src/dashboard/server/services/managed-bots/__tests__/apps-google.test.ts src/dashboard/server/services/managed-bots/__tests__/apps-google-parts.test.ts tests/integration/managed-bots/__tests__/delivery-privacy.test.ts`<br />`cd src/dashboard/frontend && npx vitest run src/components/bots/__tests__/apps-cards.test.tsx` |
| `apps.composio` | `npx vitest run src/dashboard/server/services/managed-bots/__tests__/apps-grants.test.ts`<br />`cd src/dashboard/frontend && npx vitest run src/components/bots/__tests__/apps-cards.test.tsx` |
| `apps.host` | `npx vitest run src/dashboard/server/services/managed-bots/__tests__/apps-grants.test.ts src/lib/mcp/__tests__/remote-tools.test.ts` |
| `rooms.share` | `npx vitest run src/dashboard/server/services/managed-bots/__tests__/rooms-membership.test.ts tests/integration/managed-bots/__tests__/delivery-privacy.test.ts` |
| `rooms.handoff` | `npx vitest run src/dashboard/server/services/managed-bots/__tests__/rooms-handoff.test.ts tests/integration/managed-bots/__tests__/delivery-privacy.test.ts` |
| `rooms.posts` | `npx vitest run src/dashboard/server/services/managed-bots/__tests__/rooms-posts.test.ts`<br />`cd src/dashboard/frontend && npx vitest run src/components/bots/__tests__/rooms-room.test.tsx` |
| `job.bug-investigation` | `npx vitest run src/dashboard/server/services/managed-bots/__tests__/library-catalog.test.ts`<br />`cd src/dashboard/frontend && npx vitest run src/components/bots/__tests__/library-gallery.test.tsx` |
| `job.ci-failures` | `npx vitest run src/dashboard/server/services/managed-bots/__tests__/library-catalog.test.ts`<br />`cd src/dashboard/frontend && npx vitest run src/components/bots/__tests__/library-gallery.test.tsx` |
| `job.daily-standup` | `npx vitest run src/dashboard/server/services/managed-bots/__tests__/library-catalog.test.ts`<br />`cd src/dashboard/frontend && npx vitest run src/components/bots/__tests__/library-gallery.test.tsx` |
| `job.pull-request-review` | `npx vitest run src/dashboard/server/services/managed-bots/__tests__/library-catalog.test.ts`<br />`cd src/dashboard/frontend && npx vitest run src/components/bots/__tests__/library-gallery.test.tsx` |
| `job.release-notes` | `npx vitest run src/dashboard/server/services/managed-bots/__tests__/library-catalog.test.ts`<br />`cd src/dashboard/frontend && npx vitest run src/components/bots/__tests__/library-gallery.test.tsx` |
| `job.docs-upkeep` | `npx vitest run src/dashboard/server/services/managed-bots/__tests__/library-catalog.test.ts`<br />`cd src/dashboard/frontend && npx vitest run src/components/bots/__tests__/library-gallery.test.tsx` |
| `job.deploy-watch` | `npx vitest run src/dashboard/server/services/managed-bots/__tests__/library-catalog.test.ts`<br />`cd src/dashboard/frontend && npx vitest run src/components/bots/__tests__/library-gallery.test.tsx` |
| `job.bug-intake` | `npx vitest run src/dashboard/server/services/managed-bots/__tests__/library-catalog.test.ts`<br />`cd src/dashboard/frontend && npx vitest run src/components/bots/__tests__/library-gallery.test.tsx` |
| `job.github-issue-triage` | `npx vitest run src/dashboard/server/services/managed-bots/__tests__/library-catalog.test.ts`<br />`cd src/dashboard/frontend && npx vitest run src/components/bots/__tests__/library-gallery.test.tsx` |
| `job.support-triage` | `npx vitest run src/dashboard/server/services/managed-bots/__tests__/library-catalog.test.ts`<br />`cd src/dashboard/frontend && npx vitest run src/components/bots/__tests__/library-gallery.test.tsx` |
| `job.feedback-digest` | `npx vitest run src/dashboard/server/services/managed-bots/__tests__/library-catalog.test.ts`<br />`cd src/dashboard/frontend && npx vitest run src/components/bots/__tests__/library-gallery.test.tsx` |
| `job.backlog-cleanup` | `npx vitest run src/dashboard/server/services/managed-bots/__tests__/library-catalog.test.ts`<br />`cd src/dashboard/frontend && npx vitest run src/components/bots/__tests__/library-gallery.test.tsx` |
| `job.dependency-updates` | `npx vitest run src/dashboard/server/services/managed-bots/__tests__/library-catalog.test.ts`<br />`cd src/dashboard/frontend && npx vitest run src/components/bots/__tests__/library-gallery.test.tsx` |
| `job.security-check` | `npx vitest run src/dashboard/server/services/managed-bots/__tests__/library-catalog.test.ts`<br />`cd src/dashboard/frontend && npx vitest run src/components/bots/__tests__/library-gallery.test.tsx` |
| `job.release-readiness` | `npx vitest run src/dashboard/server/services/managed-bots/__tests__/library-catalog.test.ts`<br />`cd src/dashboard/frontend && npx vitest run src/components/bots/__tests__/library-gallery.test.tsx` |
| `job.incident-notes` | `npx vitest run src/dashboard/server/services/managed-bots/__tests__/library-catalog.test.ts`<br />`cd src/dashboard/frontend && npx vitest run src/components/bots/__tests__/library-gallery.test.tsx` |
| `job.on-call-handoff` | `npx vitest run src/dashboard/server/services/managed-bots/__tests__/library-catalog.test.ts`<br />`cd src/dashboard/frontend && npx vitest run src/components/bots/__tests__/library-gallery.test.tsx` |
| `job.replies-owed` | `npx vitest run src/dashboard/server/services/managed-bots/__tests__/library-catalog.test.ts`<br />`cd src/dashboard/frontend && npx vitest run src/components/bots/__tests__/library-gallery.test.tsx` |
| `job.email-digest` | `npx vitest run src/dashboard/server/services/managed-bots/__tests__/library-catalog.test.ts`<br />`cd src/dashboard/frontend && npx vitest run src/components/bots/__tests__/library-gallery.test.tsx` |
| `job.meeting-prep` | `npx vitest run src/dashboard/server/services/managed-bots/__tests__/library-catalog.test.ts`<br />`cd src/dashboard/frontend && npx vitest run src/components/bots/__tests__/library-gallery.test.tsx` |
| `job.project-briefing` | `npx vitest run src/dashboard/server/services/managed-bots/__tests__/library-catalog.test.ts`<br />`cd src/dashboard/frontend && npx vitest run src/components/bots/__tests__/library-gallery.test.tsx` |
| `job.spec-drafting` | `npx vitest run src/dashboard/server/services/managed-bots/__tests__/library-catalog.test.ts`<br />`cd src/dashboard/frontend && npx vitest run src/components/bots/__tests__/library-gallery.test.tsx` |
| `job.unreviewed-work` | `npx vitest run src/dashboard/server/services/managed-bots/__tests__/library-catalog.test.ts`<br />`cd src/dashboard/frontend && npx vitest run src/components/bots/__tests__/library-gallery.test.tsx` |
| `job.workspace-cleanup` | `npx vitest run src/dashboard/server/services/managed-bots/__tests__/library-catalog.test.ts`<br />`cd src/dashboard/frontend && npx vitest run src/components/bots/__tests__/library-gallery.test.tsx` |
| `specialist.flywheel` | `npx vitest run src/dashboard/server/services/managed-bots/__tests__/library-specialists.test.ts`<br />`cd src/dashboard/frontend && npx vitest run src/components/bots/__tests__/library-gallery.test.tsx` |
| `specialist.ci-doctor` | `npx vitest run src/dashboard/server/services/managed-bots/__tests__/library-specialists.test.ts`<br />`cd src/dashboard/frontend && npx vitest run src/components/bots/__tests__/library-gallery.test.tsx` |
| `specialist.release-manager` | `npx vitest run src/dashboard/server/services/managed-bots/__tests__/library-specialists.test.ts`<br />`cd src/dashboard/frontend && npx vitest run src/components/bots/__tests__/library-gallery.test.tsx` |
| `specialist.product-manager` | `npx vitest run src/dashboard/server/services/managed-bots/__tests__/library-specialists.test.ts`<br />`cd src/dashboard/frontend && npx vitest run src/components/bots/__tests__/library-gallery.test.tsx` |
| `specialist.chief-of-staff` | `npx vitest run src/dashboard/server/services/managed-bots/__tests__/library-specialists.test.ts`<br />`cd src/dashboard/frontend && npx vitest run src/components/bots/__tests__/library-gallery.test.tsx` |
| `import.overdeck` | `npx vitest run src/dashboard/server/services/managed-bots/__tests__/library-import.test.ts`<br />`cd src/dashboard/frontend && npx vitest run src/components/bots/__tests__/library-gallery.test.tsx` |
| `import.openclaw` | `npx vitest run src/dashboard/server/services/managed-bots/__tests__/library-import.test.ts`<br />`cd src/dashboard/frontend && npx vitest run src/components/bots/__tests__/library-gallery.test.tsx` |
| `import.hermes` | `npx vitest run src/dashboard/server/services/managed-bots/__tests__/library-import.test.ts`<br />`cd src/dashboard/frontend && npx vitest run src/components/bots/__tests__/library-gallery.test.tsx` |
| `import.openbot` | `npx vitest run src/dashboard/server/services/managed-bots/__tests__/library-import.test.ts`<br />`cd src/dashboard/frontend && npx vitest run src/components/bots/__tests__/library-gallery.test.tsx` |
| `surfaces.desk` | `npx vitest run src/dashboard/server/services/managed-bots/__tests__/surfaces-layout.test.ts src/dashboard/server/services/managed-bots/__tests__/surfaces-habits.test.ts`<br />`cd src/dashboard/frontend && npx vitest run src/components/bots/__tests__/surfaces-navigation.test.tsx src/components/bots/__tests__/surfaces-detail.test.tsx`<br />`npm run build && cd src/dashboard/frontend && npx playwright test tests/pan-8185-bot-journey.spec.ts` |
| `surfaces.phone` | `cd src/dashboard/frontend && npx vitest run src/components/bots/__tests__/surfaces-phone.test.tsx src/components/mobile/__tests__/PhoneHome.test.tsx src/components/bots/__tests__/acceptance/__tests__/delivery-journey.test.tsx`<br />`npm run build && cd src/dashboard/frontend && npx playwright test tests/pan-8185-bot-journey.spec.ts` |
| `surfaces.notify` | `npx vitest run src/dashboard/server/services/managed-bots/__tests__/items-resume.test.ts`<br />`cd src/dashboard/frontend && npx vitest run src/components/bots/__tests__/surfaces-phone.test.tsx src/components/bots/__tests__/acceptance/__tests__/delivery-journey.test.tsx`<br />`npm run build && cd src/dashboard/frontend && npx playwright test tests/pan-8185-bot-journey.spec.ts` |
| `fleet.owner` | `npx vitest run src/lib/fleet/__tests__/owner-assign.test.ts src/dashboard/server/services/managed-bots/__tests__/apps-grants.test.ts` |
| `fleet.playbook` | `npx vitest run src/dashboard/server/services/managed-bots/__tests__/library-catalog.test.ts` |
