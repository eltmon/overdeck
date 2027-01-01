<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="logo/overdeck-dark.svg">
  <img src="logo/overdeck-light.svg" alt="Overdeck" width="300">
</picture>

**The open source control plane for AI coding agents**

[![npm version](https://img.shields.io/npm/v/%40overdeck%2Fcore.svg)](https://www.npmjs.com/package/@overdeck/core)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![Node.js Version](https://img.shields.io/badge/node-%3E%3D22-brightgreen.svg)](https://nodejs.org/)
[![Discord](https://img.shields.io/badge/Discord-join-5865F2.svg)](https://discord.gg/ZpHE2ZTv5P)
[![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](https://github.com/eltmon/overdeck/pulls)
[![Sponsor](https://img.shields.io/badge/Sponsor-%E2%9D%A4-D4A27F.svg)](https://github.com/sponsors/overdeck-ai)

[Website](https://overdeck.ai) · [Docs](https://docs.overdeck.ai) · [Quickstart](https://docs.overdeck.ai/quickstart) · [Changelog](https://docs.overdeck.ai/changelog) · [Discord](https://discord.gg/ZpHE2ZTv5P)

</div>

Overdeck is built for humans who direct code. Run many coding agents across harnesses, models and machines, carry work from a conversation or an issue to a merged pull request, and see what every agent is doing and what it changed. It is free, MIT licensed, and runs on your own machine with the coding agents you already use.

**Works with** Claude Code, Codex, Pi, Kimi Code, OpenCode, Grok Build, Muse Code, Prime Agent and Antigravity.

<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/readme/command-deck-dark.webp">
  <img src="docs/readme/command-deck-light.webp" alt="The Overdeck dashboard: the top bar counts the agents working and what needs you, the left column lists the project's conversations, and an open conversation ends its turn with a card of the files it changed." width="900">
</picture>

</div>

## Quick Start

Try it once:

```bash
npx @overdeck/core
```

This starts Overdeck and opens the dashboard in your browser. No global install step is needed. To read an OKF bundle or a Markdown wiki without the dashboard, run `npx @overdeck/okf <path>`.

Or install the commands:

```bash
curl -fsSL https://overdeck.ai/install | sh
overdeck up
```

The script keeps the `overdeck` and `pan` commands in `~/.local`, without sudo. `npm install -g @overdeck/core` does the same through npm, and the desktop app for Linux, macOS and Windows is published separately as `@overdeck/desktop`. The dashboard installs Herdr and the other tools agents need at its first start. On Windows, use the desktop app: conversations with Claude Code, Codex and Google Antigravity run there, and other coding agents, the sandbox for agents, Docker stacks and tmux are not there yet.

**`npx` requires Node.js 22.16+** (or 24+). To run agents you need one coding agent that is signed in (Claude Code is the default); Home has a button to install one and a button to sign in. If your shell's default Node is older, Overdeck relaunches under a compatible Node it finds (Homebrew `node@22`, nvm, fnm, volta or asdf). If none is found, it prints the install command for your setup.

The dashboard runs at https://overdeck.localhost, or http://localhost:3011 if you skip HTTPS setup. The [quickstart](https://docs.overdeck.ai/quickstart) covers every install path, adding a project and starting your first agent.

---

## What is in Overdeck

Overdeck has several big parts. Use one, or all of them together.

| | |
|:--|:--|
| [**Conversations that show their work**](#conversations-that-show-their-work) | Talk to an agent, see exactly what it changed, and send your own edits out as a pull request |
| [**An issue pipeline**](#an-issue-pipeline) | Hand over an issue. Agents plan it, build it, review it and test it, and you click Merge |
| [**Any harness, any model**](#any-harness-any-model) | Nine coding agents, with a model and an effort level for each role |
| [**Every machine you own**](#every-machine-you-own) | Link your machines, start work on any of them, and answer agents from your phone |
| [**A browser, files and a terminal**](#a-browser-files-and-a-terminal) | A real browser tab, a file explorer and an editor beside every conversation |
| [**Skills, memory and rules**](#skills-memory-and-rules) | Teach Overdeck something once and every agent knows it, on every harness |
| [**MCP, bots and webhooks**](#mcp-bots-and-webhooks) | Work from GitHub, Jira, Linear, Slack and Google Chat, MCP tools, chat bots and webhooks |
| [**See what needs you**](#see-what-needs-you) | One list of every question, plan and permission prompt, plus usage and cost |
| [**Queues and loops**](#queues-and-loops) | Order books, the Flywheel, gauntlet lanes, workers and schedules |
| [**Safety and operations**](#safety-and-operations) | Git guardrails, safe shutdown, crash recovery and an emergency stop |

The [full feature list](https://overdeck.ai/features/) covers every area, each with a link to its docs.

### Conversations that show their work

Start a conversation with any coding agent, watch it work, and see what it changed without leaving the chat.

- **Turn cards.** Every turn that edits files ends with a card: the files, the lines added and removed, and whether the commit is pushed.
- **Code beside the chat.** Open any file next to the conversation, with a bar on each line that conversation changed. A diff window reviews all turns, compares against main, or compares any two refs.
- **Steer, queue, rewind.** Interrupt a running turn with your next message, queue one for when the turn ends, or rewind to an earlier message and restore the files too.
- **Fork and hand off.** Start a new conversation from any finished reply, or carry a summary into a fresh one when the context window fills up.
- **Four at once.** Open up to four conversations side by side, on different harnesses and models, each with its own composer.
- **The terminal behind it.** Switch any live conversation between its rendered view and the raw terminal of the same session.

Docs: [Conversations](https://docs.overdeck.ai/features/conversations) · [Command Deck](https://docs.overdeck.ai/features/mission-control)

<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/readme/side-by-side-dark.webp">
  <img src="docs/readme/side-by-side-light.webp" alt="Two conversations open side by side in the Overdeck dashboard, each with its own turn card and composer." width="900">
</picture>

</div>

### An issue pipeline

When the work is bigger than one conversation, hand over the issue. `pan start` plans it, makes a workspace and starts a work agent, and specialist agents take it the rest of the way.

```
 Issue        Plan         Work          Review       Test         Merge
┌──────┐    ┌──────┐    ┌──────────┐    ┌──────┐    ┌──────┐    ┌──────────┐
│ From │ ─► │ PRD  │ ─► │ An agent │ ─► │ Code │ ─► │ Test │ ─► │ You      │
│ your │    │ and  │    │ builds   │    │ rev- │    │ suite│    │ click    │
│ trac-│    │ a    │    │ in its   │    │ iew  │    │ and  │    │ Merge    │
│ ker  │    │ plan │    │ own git  │    │      │    │ UAT  │    │          │
│      │    │      │    │ worktree │    │      │    │      │    │          │
└──────┘    └──────┘    └──────────┘    └──────┘    └──────┘    └──────────┘
 GitHub Issues, Linear, Rally or Jira.   Every role runs on the model you choose.
```

- **Planning first.** A planning agent writes a PRD and a checklist plan, committed to your repo, before any code. Skip it with `--plan skip`.
- **Its own workspace.** Each issue gets its own git worktree and feature branch, with an optional Docker Compose stack, so several agents work at once without conflicts.
- **A verification gate.** Typecheck, lint and tests run on the pull request before review starts, and failing CI checks go back to the work agent with log excerpts.
- **Review at the exact commit.** A review agent approves the pull request or requests changes. In full mode, four reviewers check correctness, security, performance and requirements in parallel and one writes the verdict.
- **Tests and browser UAT.** A test agent runs your suite and can drive the app in a browser against the acceptance criteria.
- **One merge gate.** The Merge button, opt-in auto-merge and the opt-in merge train all ask the same gate: approved at head, green, mergeable. A merge train assembles ready pull requests into one batch you can test, then lands them together.
- **Your tracker and your host.** Issues from GitHub Issues, Linear, Rally or Jira. Pull requests on GitHub and merge requests on GitLab. One issue can span several repositories.

Docs: [Issue pipeline](https://docs.overdeck.ai/features/issue-pipeline) · [Planning](https://docs.overdeck.ai/features/planning) · [Workspaces](https://docs.overdeck.ai/features/workspaces) · [Review convoy](https://docs.overdeck.ai/features/convoys) · [Merge trains](https://docs.overdeck.ai/features/merge-batches) · [Issue trackers](https://docs.overdeck.ai/configuration/issue-trackers)

<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/readme/pipeline-dark.webp">
  <img src="docs/readme/pipeline-light.webp" alt="The Pipeline page for the overdeck project: tiles for active issues, work running and ready to merge, then issues grouped under Ship, Review and Work, each with its agent, model and running time." width="900">
</picture>

</div>

### Any harness, any model

Overdeck drives the coding agents you already use. Pick the project, machine, model, harness and effort for each conversation, and a model for each role in the pipeline.

| Harness | Used for |
|:--------|:---------|
| **Claude Code** | The default for every workflow |
| **Codex** | OpenAI models |
| **Pi** | xAI, MiniMax, Z.AI, OpenRouter, Groq, Mistral and other providers |
| **Kimi Code** | Kimi models, natively or over the Agent Client Protocol |
| **OpenCode** | OpenCode Go and Zen |
| **Grok Build** | A Grok Build sign-in |
| **Muse Code** | Meta Muse models |
| **Prime Agent** | Opt-in multi-provider work |
| **Antigravity** | Gemini models, which run only here, with a Google sign-in, an API key or Agent Platform |

- **A model for each role.** Choose the model for planning, work, review, test and every other role, or apply a whole lineup as a preset with a preview and undo.
- **Reasoning effort.** Set effort per role, project or conversation, and change it while a conversation runs.
- **Plan usage.** A widget shows how much of each subscription limit is used and when it resets, for twelve providers, pooled across your accounts.
- **Cost you can read.** What every agent and conversation spent, priced at API rates, with a badge on spend your plan already covers.
- **Local models.** Point Claude Code agents at a model served by Ollama. Experimental.
- **Council.** Ask models of several makers the same question and get one answer that was checked in your code.

<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/readme/new-conversation-dark.webp">
  <img src="docs/readme/new-conversation-light.webp" alt="The New conversation dialog: project, machine and working directory, then model, harness and effort, an optional linked issue and first message, and context switches." width="900">
</picture>

</div>

Docs: [Harnesses](https://docs.overdeck.ai/configuration/harnesses) · [Model routing](https://docs.overdeck.ai/configuration/model-routing) · [Presets](https://docs.overdeck.ai/configuration/model-presets) · [Effort](https://docs.overdeck.ai/configuration/effort) · [Usage](https://docs.overdeck.ai/features/usage) · [Council](https://docs.overdeck.ai/features/council)

### Every machine you own

Each machine runs its own Overdeck, and you link them over an end-to-end encrypted channel.

- **One conversation list.** Every linked machine's conversations appear next to your own, and you can send, answer and stop them from here.
- **Pull here.** Move a running conversation to the machine you are on, with its uncommitted changes.
- **Start work anywhere.** Start an issue, a worker or a conversation on a linked machine, an SSH host or a Fly.io machine.
- **Phone and push.** Install the dashboard on your phone, get an encrypted push from your own machine when an agent needs you, and answer in three taps. Native iPhone and Android apps are in testing.
- **Desktop app.** Linux, macOS and Windows, with a tray and native notifications. On Windows it runs conversations with Claude Code, Codex and Google Antigravity; other coding agents, the sandbox for agents, Docker stacks and tmux are not there yet.
- **Session Vault.** An encrypted backup of your conversations to a git remote you own, so another machine can continue them.
- **Shared sessions.** Share a live conversation by link, and hand a viewer control when you choose. Early; sharing needs a free overdeck.ai account, and any GitHub account can sign in.

Docs: [Overdeck Anywhere](https://docs.overdeck.ai/anywhere) · [Linked machines](https://docs.overdeck.ai/configuration/linked-machines) · [Phone](https://docs.overdeck.ai/configuration/phone) · [Desktop app](https://docs.overdeck.ai/features/desktop-app) · [Session Vault](https://docs.overdeck.ai/configuration/session-vault)

### A browser, files and a terminal

Everything an agent touches sits beside the conversation, so you and the agent look at the same thing.

- **Browser pane.** A real Chromium tab streams next to the chat, with profiles, device sizes and tabs that survive restarts.
- **Design Mode.** Point at elements on a page, write notes and hand them to an agent, with the React component and source on development builds.
- **Agents drive the browser.** Agents click, type and read pages while you watch, and one click takes control back. Early.
- **File explorer and editor.** A git-colored tree, go to file, project search, and a Monaco editor with autosave.
- **Edit to pull request.** Your own edits go to their own branch and out as a pull request.
- **Viewers.** Images, PDFs, CSV, SQLite, notebooks, Office files, Mermaid diagrams and rendered Markdown.

Docs: [Browser](https://docs.overdeck.ai/features/browser) · [File explorer and editor](https://docs.overdeck.ai/features/file-explorer)

### Skills, memory and rules

Teach Overdeck something once. It reaches every agent Overdeck launches, on every harness and every machine.

- **Bundled skills** in the SKILL.md format, synced to Claude Code, Codex and Pi, with a switch for each one per project, issue or conversation.
- **Skill packs.** Add third-party skill repositories pinned to a commit you approve, for one project, one issue or one running conversation.
- **Project memory.** Short facts committed with your repo, so every agent sees the same list after a `git pull`.
- **Context layers.** Rules for every machine, one project or one machine, delivered only to sessions Overdeck launches. Overdeck never writes your `CLAUDE.md` or `AGENTS.md`.

Docs: [Skills](https://docs.overdeck.ai/features/skills) · [Skill packs](https://docs.overdeck.ai/features/skill-packs) · [Memory](https://docs.overdeck.ai/configuration/memory) · [Context layers](https://docs.overdeck.ai/configuration/context-layers)

### MCP, bots and webhooks

- **Tools for your agents.** Claude Code, Codex, OpenCode, Kimi Code, Grok Build and Antigravity agents start with Overdeck's MCP server, with tools to read, message, start and answer work. Other harnesses get the matching `pan` commands.
- **An MCP server for outside tools.** Connect any MCP client over HTTP or stdio with a scoped, revocable token, or OAuth sign-ins you approve in the dashboard.
- **Connect a bot.** Give a chat bot scoped access with one pasted message.
- **Webhook triggers.** GitHub, CI or Stripe can message or start a conversation through a secret URL.
- **Secret requests.** An agent asks for a secret in a masked dialog, and the value never enters the transcript.
- **Start work from where you talk.** Delegate a [GitHub](https://docs.overdeck.ai/configuration/issue-trackers#delegate-from-github-issues), [Jira](https://docs.overdeck.ai/configuration/issue-trackers#delegate-work-from-jira-with-status-and-comment-replies) or [Linear](https://docs.overdeck.ai/configuration/linear-agent) issue to Overdeck, or mention it in [Slack](https://docs.overdeck.ai/configuration/slack) or [Google Chat](https://docs.overdeck.ai/configuration/google-chat). It answers there. The Slack and Google Chat apps are still private.
- **You decide what other people start.** What somebody else writes in Slack, Google Chat, Linear, GitHub, Jira or Rally waits in To approve until you say yes. Not every way into Overdeck waits yet: see [which ways wait](https://docs.overdeck.ai/configuration/to-approve#which-ways-wait).

Docs: [MCP server](https://docs.overdeck.ai/configuration/mcp) · [Connect a bot](https://docs.overdeck.ai/configuration/bots) · [Webhook triggers](https://docs.overdeck.ai/configuration/triggers) · [To approve](https://docs.overdeck.ai/configuration/to-approve)

### See what needs you

- **Needs you.** Every question, plan to approve and permission prompt waits in one counted list, and you answer in place.
- **Home.** What needs you, what is ready for you, what is working and what finished. Go through it with the keyboard: answer, approve, start, next.
- **Project home.** One project's conversations, pipeline and recent commits.
- **Pipeline and Board.** Every issue by phase across projects, or as a kanban board.
- **Command palette.** `Ctrl+K` finds actions, files, issues, conversations and memory.
- **Voice.** Dictate into the composer, and hear agent activity spoken aloud if you turn it on.

Docs: [Dashboard views](https://docs.overdeck.ai/features/dashboard-views) · [Keyboard shortcuts](https://docs.overdeck.ai/features/keyboard-shortcuts) · [Voice](https://docs.overdeck.ai/configuration/voice)

<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/readme/home-dark.webp">
  <img src="docs/readme/home-light.webp" alt="Home: the message box, and below it what needs you, with a question and its answers selected, a plan to approve, and the keys that answer them." width="900">
</picture>

</div>

### Queues and loops

For work that should keep moving while you do something else.

- **Workers and swarm.** Delegate a brief to another agent and get its report back, or let a foreman run a plan's independent items in parallel worktrees.
- **Gauntlet lanes.** Launch builder and critic conversations on any harness. The Gauntlet Loop skill runs builders against blind critics until every area meets a named quality bar.
- **Schedules.** Send a stored prompt to a conversation hourly, daily, weekly or by cron, and queue a message for when a usage limit resets.
- **Order books.** Queue a campaign of issues with a parallel lane and a one-at-a-time lane. Early.
- **The Flywheel.** A loop that picks the next issue, starts it and watches its pull request land. Early: today it is the loop Overdeck uses to build itself.

Docs: [Workers](https://docs.overdeck.ai/reference/workers) · [Swarm](https://docs.overdeck.ai/features/swarm) · [Gauntlet lanes](https://docs.overdeck.ai/reference/lanes) · [Order books](https://docs.overdeck.ai/configuration/order-books) · [The Flywheel](https://docs.overdeck.ai/features/flywheel)

### Safety and operations

- **Git guardrails.** Agent pushes that force, delete a branch or update the default branch are refused.
- **Safe shutdown.** `pan shutdown` lets every agent finish its tool call, then tells you it is safe to reboot.
- **Resume after a crash.** After a reboot or crash, pick which conversations and agents to resume.
- **Emergency stop.** Stop every agent at once from the menu, the palette or a shortcut.
- **A watchdog.** It pokes stuck agents and resumes crashed work agents.
- **Health checks.** `pan doctor` checks the system and its dependencies, and `pan diagnose` collects a redacted bundle and starts an agent on the problem.
- **Opt-in extras.** Semgrep scans on each branch, computer use for desktop apps, and agent isolation with a sandbox and a per-agent token (early).

Docs: [Permissions](https://docs.overdeck.ai/configuration/permissions) · [Operating Overdeck](https://docs.overdeck.ai/guides/operating) · [Safe shutdown](https://docs.overdeck.ai/features/safe-shutdown)

---

## The same work from a terminal

More than 100 `pan` commands cover the same work as the dashboard. The CLI, the dashboard and any script that can make an HTTP request drive the same REST surface.

```bash
# Start the dashboard
overdeck up

# Start a work agent on an issue
pan start PAN-123

# See the running agents
pan status

# Send a running agent a message
pan tell PAN-123 "use the retry helper"

# Open a file at a line in the dashboard
pan open src/server.ts --line 120

# Pull a conversation to this machine
pan conv pull @desk/<conversation>
```

See the [CLI reference](https://docs.overdeck.ai/cli/overview).

---

## Requirements

### Before you start
- **Desktop app:** nothing on Windows, on macOS or on a normal Linux with glibc.
- **`npx` or npm:** Node.js 22.16+ (or 24+).

### Installed by Overdeck
The dashboard uses what your computer already has and gets the rest by itself, without sudo or Homebrew. Every download is checked against a pinned checksum ([the list](docs/MANAGED-TOOLS.md)).
- At the first start: Git, tmux, Herdr (the default terminal backend) and, for the desktop app, Node.js
- With a button on Home: Claude Code, Codex, Pi, OpenCode and the GitHub CLI
- On Linux, for agent isolation: socat and, when agent isolation is on, bubblewrap (through your package manager, which asks for your password)

### Optional
- Docker (workspace containers and Traefik)
- mkcert (HTTPS certificates)
- GitLab CLI (`glab`) for GitLab projects
- A Linear, Jira or Rally API key for those trackers

---

## Project status

Overdeck is used every day to develop itself and several other projects. Most of the code in this repository was planned, written, reviewed, tested and merged by Overdeck's own pipeline.

- **2,100+ merged pull requests** and **3,500+ closed issues** in this repository
- **9 coding agents** and **4 issue trackers** (GitHub Issues, Linear, Rally, Jira)

Under the hood: an Effect.js and TypeScript server, a React frontend over typed WebSocket RPC, SQLite for local data, and Electron for the desktop app.

---

## Documentation

Full documentation is at **[docs.overdeck.ai](https://docs.overdeck.ai)**.

| Document | Description |
|----------|-------------|
| [Quickstart](https://docs.overdeck.ai/quickstart) | Install Overdeck, add a project and start your first agent |
| [Core concepts](https://docs.overdeck.ai/concepts) | Agents, workspaces, the pipeline and model routing |
| [Features](https://docs.overdeck.ai/features/mission-control) | Command Deck and every other feature |
| [CLI reference](https://docs.overdeck.ai/cli/overview) | Every command |
| [Guides](https://docs.overdeck.ai/guides/operating) | Operating Overdeck day to day |
| [Changelog](https://docs.overdeck.ai/changelog) | What shipped in each release |

---

## Community and support

Questions, ideas or stuck? Ask the team and other Overdeck users in the [**Overdeck Discord**](https://discord.gg/ZpHE2ZTv5P). Report bugs and request features in [GitHub Issues](https://github.com/eltmon/overdeck/issues), with your version from `pan --version`, your OS and harness, and the output of `pan doctor`.

## Support Overdeck

Overdeck is free, MIT-licensed, and built by one developer directing a fleet of agents. The fleet isn't free: the model bills behind Overdeck's own development run about **$1,000/month**, all self-funded.

If Overdeck saves you time, [**sponsoring on GitHub**](https://github.com/sponsors/overdeck-ai) directly keeps the agents running. Even $5/month genuinely helps.

---

## Contributing

Contributions welcome! See [CONTRIBUTING.md](CONTRIBUTING.md) for guidelines.

---

## License

MIT License - see [LICENSE](LICENSE) for details.

The hosted-service code in [`services/`](services/) (the overdeck.ai account service, the Shared Sessions share service, the Anywhere connect service and the MCP relay) is licensed separately under the [Functional Source License, Version 1.1, MIT Future License](services/LICENSE.md) (FSL-1.1-MIT). You can read, run, modify and self-host it, including inside your company; you cannot offer it as a competing commercial service. Each release becomes MIT two years after it is made available.

---

<div align="center">
<p><a href="https://overdeck.ai">Website</a> · <a href="https://docs.overdeck.ai">Documentation</a> · <a href="https://discord.gg/ZpHE2ZTv5P">Discord</a> · <a href="https://github.com/eltmon/overdeck">GitHub</a> · <a href="https://www.npmjs.com/package/@overdeck/core">npm</a> · <a href="https://github.com/sponsors/overdeck-ai">Sponsor</a></p>
</div>
