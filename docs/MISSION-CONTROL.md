# Mission Control & Shadow Engineering

## Overview

Mission Control is Overdeck's default landing view — a unified monitoring interface for all active projects, features, and AI agent activity. Shadow Engineering is a companion mode for teams adopting AI-assisted development incrementally.

## Mission Control

### Layout

The desktop frame has left navigation, routed main content, and an optional right activity panel. The left navigation shows projects, conversations, issues and workspaces. The main area shows the selected view, including conversations and issue cockpits. The activity panel keeps the cross-session feed beside any view.

Use the top bar's History icon or press `]` outside an editor to toggle the activity panel. It remembers its open state in `overdeck.ui.sessionFeedSidebarOpen` and its width in `overdeck.ui.sessionFeedSidebarWidth`. Until you open or close it once, it starts open only where the page beside it keeps 480 px, and closed in a window below 900 px, so it never covers a phone screen on first load. The panel starts at 320 px; drag its left edge to resize it between 240 and 640 px. It shrinks to leave the page 480 px; below 900 px, or when even 240 px would not leave that much, it becomes a right overlay drawer; click outside it or use Close activity feed to dismiss it. Selecting a feed entry navigates without closing the panel. The `/activity` page remains another home for the same feed.

The panel's Project scope includes the selected project's issues and conversations. With no selected project, No project or All projects, Project is hidden and Global remains available. Needs you remains available in every scope.

### Project Tree

Projects appear as collapsible folders. Each active feature shows:

| Element | Description |
|---------|-------------|
| Status indicator | Spinner if agent is running, circle if idle |
| Issue ID | PAN-123, MIN-456, etc. |
| State label | Idle, Planning, In Progress, In Review, Done, Has Context, Suspended |

State labels are computed from multiple signals: tmux session presence, heartbeat freshness (10-minute threshold), review/test status from SQLite (`review_status` in `overdeck.db`), and the `agents` table in `overdeck.db`. Agent state files are no longer read for runtime status; they are kept only as a rollback/rebuild source.

### Activity View

When you click a feature, the main panel shows all agent sessions unified into one scrollable view. Each session appears as a collapsible section with:

- **Type badge**: PLANNING (blue), WORK (green), REVIEW (amber), TEST (indigo), MERGE (pink)
- **Model**: Which Claude/LLM model the agent used (e.g., Opus 4.6, Sonnet 4.5)
- **Duration**: How long the session ran
- **Status dot**: Green pulse (running), gray (completed), red (failed)
- **Transcript**: Full agent output with tail-anchored auto-scroll for running sessions

**Section Isolation Mode**: Click a section header to view it full-screen. Press `Esc` or use the browser back button to return. The isolated view includes model display and a prominent keyboard hint.

## Issue cockpit data sources

The Stage issue tab (the per-issue Mission Control view) renders the shared issue
view (see `docs/ISSUE-VIEW.md`, "One view, two shells") and builds no session tree
of its own (PAN-5246). The issue view reads two sources:

1. **The dashboard store's agents** — the issue's conversations: the conversation
   header's agent menu, the pipeline strip's phase buttons and the Details
   pipeline table's agent rows.
2. **The backend pane inventory** — live phases and pane-only rows: a phase with a
   live backend pane and no agent record is live in the strip and has its own row
   in the Details pipeline table.

The session tree is the Command Deck issue tree, fed by `/api/session-trees`: its
rows exist because a backend pane exists, and it carries each session's harness,
terminal session and runtime state.

### Lint node (PAN-2665)

The `/api/session-trees` response synthesizes a `type: 'lint'` `SessionNode`,
ordered between Work and Review, from
`<workspace>/.overdeck/verification-latest.json`. The verification runner at
`src/lib/cloister/verification-runner.ts` writes the artifact through
`src/lib/cloister/verification-artifact.ts`, and
`src/dashboard/server/routes/command-deck-lint-node.ts` builds the node. The
node has no agent process, tmux session, or JSONL transcript backing it.

Clicking the Lint node opens `VerificationGatesPanel`, which renders the gate
table and any failing-gate output captured in the artifact.

The phase banner's "writing code" headline is driven by a live work section
(`type === 'work' && status === 'running'`) from the activity feed, not by the
presence of a plan or review row.

## Session end gating in the activity feed

`HappenedFeed` renders a "finished the plan" line only when a planning section has
both `endedAt` set and `planningComplete === true`. A planning session that ends
without completing the plan renders a neutral "stopped planning" line instead, so
operators are not told a plan is done while the agent is still thinking or blocked.
Other session types render their done-line whenever `endedAt` is present. Live
sections with `awaitingInput === true` render a "Waiting on you to answer a
question" attention line.

### Badge Bar

Quick-access badges appear below the feature header:

| Badge | What it shows |
|-------|---------------|
| Tasks | Opens tasks task panel for the feature |
| STATE | Renders STATE.md from the workspace's `.planning/` directory |
| PRD | Renders PRD.md (grayed out if not generated) |
| Status | AI-generated progress review comparing code against PRD |
| Inference | Shadow Engineering inference document (only for shadow workspaces) |
| Discussions | Synced issue tracker discussions |
| Transcripts | Uploaded meeting transcripts |
| Upload | Attach transcripts or notes to the feature |
| Sync | Pull latest discussions from GitHub/Linear |

### Status Reviews

Click the **Status** badge to generate an AI-powered progress review. The review:

1. Gathers context: PRD, STATE.md, git diff, commit log, file changes, review/test status
2. Sends everything to the status review model (`models.status_review_model` in `~/.overdeck/config.yaml`)
3. Returns a structured analysis: summary, PRD coverage table, risk assessment, and recommendations

If no API key is configured, a static template with raw data is shown as fallback.

## Shadow Engineering

### Concept

Shadow Engineering is for teams that want AI assistance without replacing their existing workflow. Instead of AI *doing* the work, AI *observes, documents, and assists*.

| Standard Mode | Shadow Engineering |
|--------------|-------------------|
| Planning agent creates PRD | Monitoring agent infers plan from artifacts |
| Work agent implements features | Observer watches human PRs and comments |
| AI drives the work | AI shadows the work |
| PRD.md generated | Inference Document produced |

### How It Works

1. **Enable Shadow Mode**: When creating a feature workspace, toggle "Shadow Engineering" on
2. **Monitoring Agent**: Analyzes available artifacts (issue description, tracker comments, meeting transcripts, PR descriptions) and produces an **Inference Document** — the AI's working understanding of what the team is building
3. **Inference Document**: Not a prescriptive PRD but an inferred understanding. Surfaces gaps, ambiguities, and risks. Updates as new artifacts arrive
4. **Observer Agent**: Watches the team's actual development. Comments on PRs with observations and suggestions. Only commits code when explicitly asked

### Value Proposition

> **AI that learns your team before it leads.**

Shadow Engineering lets existing engineers keep working their way while Overdeck's AI observes, documents, and assists. It learns the codebase, patterns, and team approach — so when you're ready to go further, the AI already understands how you build.

**Target audience**: Engineering leaders at organizations that:
- Want to adopt AI-assisted development gradually
- Need to maintain existing workflows during transition
- Want AI oversight and documentation without AI-driven changes
- Are evaluating AI coding tools but need a low-risk entry point

### Shadow Workspaces in the UI

Shadow workspaces are visually distinct in Mission Control:
- Marked with a shadow indicator in the project tree
- Show the **Inference** badge instead of generating PRDs
- Inference modal includes an explanation of what the document represents

## Planning Artifacts

Each feature workspace has a `.planning/` directory:

```
feature-pan-XXX/.planning/
├── PRD.md                    # Product requirements (generated or manual)
├── STATE.md                  # Current progress notes
├── INFERENCE.md              # Shadow Engineering inference document
├── STATUS_REVIEW.md          # Latest AI-generated status review
├── transcripts/              # Uploaded meeting transcripts
├── discussions/              # Synced tracker discussions
└── notes/                    # Ad-hoc notes and documents
```

### Uploading Artifacts

Use the **Upload** badge to attach markdown or text files. Files are categorized as transcripts or notes and stored in the appropriate subdirectory.

### Syncing Discussions

Click **Sync** to pull the latest comments from GitHub Issues or Linear. Discussions are converted to markdown and stored in `.planning/discussions/`.

## Configuration

### Model Selection

The model used for status reviews is `models.status_review_model` in `~/.overdeck/config.yaml` (default `claude-sonnet-5-5`). The Settings page has no control for it.

### Adding Projects

Projects are configured in `~/.overdeck/config.yaml`. Any project with active workspaces appears in Mission Control's project tree.

## Conversations

Mission Control includes a **Conversations** panel for managing Claude Code chat sessions directly through the dashboard.

### Conversation List

The conversation list shows all active and ended sessions:

- **Status indicator**: Green pulse (running), gray (ended)
- **Model badge**: Which model the conversation is using
- **Title**: Auto-generated from the first message, or manually renamed
- **Cost**: Estimated token cost for the session

### Composer command lanes

The conversation composer has three distinct lanes. The leading slash decides whether Overdeck handles the text or sends it to the active coding harness:

```text
/pan start PAN-1987  → Overdeck operator command; intercepted before the harness
/model               → Harness-native command; availability varies by harness
ordinary text        → Prompt delivered unchanged to the active harness
```

Unprefixed text such as `pan start PAN-1987` remains an ordinary prompt. This preserves the ability to ask an agent to run or discuss a CLI command without accidentally invoking the dashboard control plane.

Overdeck commands return one of four result forms:

- **Captured** commands finish during the request and render their completed or failed status plus bounded, monospace output. A truncation notice appears when output exceeds the server limit.
- **Detached** commands register an activity before starting background work, return immediately with its accepted activity ID, and update that same Mission Control entry to running, completed, or failed with bounded output.
- **UI** commands open an existing dashboard dialog, such as the handoff or fork dialog, rather than adding command text to the agent transcript.
- **Terminal-only** commands are recognized but rejected in the composer with an actionable instruction to run them in a terminal.

Commands with dialog consequences first render a confirmation control backed by a single-use nonce. Destructive commands also require the exact case-sensitive confirmation text shown in the control. Confirmations are bound to the selected target and canonical command arguments, expire after five minutes, and cannot be replayed.

### Forking Conversations

Click the fork icon on any conversation to create a continuation. The fork dialog offers:

| Option | Description |
|--------|-------------|
| **Plain fork** | Copy raw JSONL history (from last compaction point) without generating a summary |
| **Fast summary** | Use a heuristic local summary instead of calling an LLM |
| **Include thinking** | Include thinking block content in the summary (off by default) |
| **Summary model** | Which model generates the summary (when Fast summary is off) |
| **Launch model** | Which model the new conversation uses |

**Summary fork** (default) distills the conversation into a structured checkpoint and injects it as the first message. **Plain fork** copies the raw history with `--resume`. See [FORKS.md](./FORKS.md) for full details on fork behavior, thinking block handling, and model-switching considerations.
