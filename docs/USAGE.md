# Overdeck Usage Guide

**Detailed installation, configuration, and usage guide for Overdeck CLI**

---

## Table of Contents

- [Installation](#installation)
- [Requirements](#requirements)
- [Configuration](#configuration)
- [Commands Reference](#commands-reference)
- [Workspaces](#workspaces)
- [Specialists](#specialists)
- [Skills](#skills)
- [Troubleshooting](#troubleshooting)

---

## Installation

### Quick Install

```bash
npx @overdeck/core
```

**That's it!** Overdeck starts the browser/server experience and opens the dashboard at https://overdeck.localhost (or http://localhost:3010 if you skip HTTPS setup).

For a full local install with reusable `overdeck` and `pan` commands:

```bash
npm install -g @overdeck/core && pan install && pan up
```

### Step-by-Step Installation

1. **Install the CLI:**
   ```bash
   npm install -g @overdeck/core
   ```

2. **Run the installation wizard:**
   ```bash
   pan install
   ```

   This will:
   - Install dependencies (ttyd, tasks)
   - Set up Traefik for local HTTPS
   - Generate SSL certificates (if mkcert is installed)
   - Create `~/.overdeck/` directory structure

3. **Sync skills to Claude Code:**
   ```bash
   pan sync
   ```

4. **Start the dashboard:**
   ```bash
   pan up
   ```

### From a source checkout

```bash
git clone https://github.com/eltmon/overdeck.git
cd overdeck
bun install
npm run build
npm link   # or: node dist/cli/index.js install
```

`npm link` is the usual path once the build exists. Without it, `node dist/cli/index.js install` (or `pan sync`) writes a `pan`/`overdeck` shim to `~/.overdeck/cli-bin` and, when your shell doesn't already resolve `pan`, appends a guarded PATH line to its startup file automatically (PAN-7056) — the shim directory goes last on PATH, so it never shadows an `npm install -g` or `npm link`. Open a new terminal afterward. Agents launched by Overdeck get `pan` from `~/.overdeck/cli-bin` automatically regardless — every non-remote launcher writes this shim at spawn time (PAN-2630), so the PATH step is only for your own shell.

`bun install` in the primary checkout also copies the hook scripts into `~/.overdeck/bin`; in a feature workspace or other linked worktree not on `main` it leaves them unchanged. See `docs/BUILD.md` for the full list of writers.

---

## Requirements

### Required

- **Node.js 22.16+** (or 24+) - Runtime environment
- **Git** - For worktree-based workspaces
- **ttyd** - Web terminal for interactive planning sessions (auto-installed)
- **GitHub CLI (`gh`)** - For GitHub integration ([Install](https://cli.github.com/))
- **GitLab CLI (`glab`)** - For GitLab integration (if using GitLab) ([Install](https://gitlab.com/gitlab-org/cli))

### Optional

- **Docker** - For Traefik and workspace containers
- **tmux** - Only with `terminal.backend: tmux`; Herdr is the default terminal backend
- **mkcert** - For HTTPS certificates (recommended)
- **Linear API key** - For issue tracking integration
- **Task commands (`pan task`)** - Read and update the xBRIEF checklist through Overdeck's built-in task state door.
- **Google Stitch** - AI-powered UI design, through the `stitch` skill pack and a Stitch API key

### Platform Support

The Overdeck dashboard includes terminal streaming, which requires a native binary (`node-pty`). Prebuilt binaries are available for:

| Platform | Architecture | Support |
|----------|-------------|---------|
| macOS | Intel (x64) | ✅ Prebuilt |
| macOS | Apple Silicon (arm64) | ✅ Prebuilt |
| Linux | x64 (glibc) | ✅ Prebuilt |
| Linux | arm64 (glibc) | ✅ Prebuilt |
| Linux | musl (Alpine) | ✅ Prebuilt |
| Windows | x64 | ✅ Prebuilt |

If a prebuilt binary is not available for your platform, node-gyp will automatically compile from source during installation (requires Python and build tools).

### Why CLI tools instead of API tokens?

Overdeck uses `gh` and `glab` CLIs instead of raw API tokens because:
- **Better auth**: OAuth tokens that auto-refresh (no expiring PATs)
- **Simpler setup**: `gh auth login` handles everything
- **Agent-friendly**: Agents can use them for PRs, merges, reviews

---

## Configuration

### Environment File

Create `~/.overdeck.env`:

```bash
LINEAR_API_KEY=lin_api_xxxxx
GITHUB_TOKEN=ghp_xxxxx  # Optional: for GitHub-tracked projects
RALLY_API_KEY=_xxxxx    # Optional: for Rally as secondary tracker
JIRA_API_TOKEN=xxxxx    # Optional: for tracker: jira projects not connected in Settings (plus JIRA_EMAIL on Cloud and JIRA_BASE_URL)
```

### Issue Trackers

Overdeck supports multiple issue trackers:

| Tracker | Role | Configuration |
|---------|------|---------------|
| **Linear** | Primary tracker | `LINEAR_API_KEY` in `.overdeck.env` |
| **GitHub Issues** | Secondary tracker | `GITHUB_TOKEN` or `gh auth login` |
| **GitLab Issues** | Secondary tracker | `glab auth login` |
| **Rally** | Secondary tracker | `RALLY_API_KEY` in `.overdeck.env` |
| **Jira** | Per-project tracker (`tracker: jira`) | Settings → Tracker Keys → Connect Jira (Atlassian sign-in when offered, or an API token), or `JIRA_API_TOKEN`, `JIRA_EMAIL`, `JIRA_BASE_URL` in `.overdeck.env` |

Secondary trackers sync issues to the dashboard alongside Linear issues, allowing unified project management.

For GitHub repositories under several owners (your account and organizations), Overdeck acts as the GitHub App's bot where the App is installed and as your `gh` account elsewhere. See [GitHub organizations and identities](../configuration/issue-trackers.mdx#github-organizations-and-identities).

#### Rally Features and Derived Status

Rally Features (PortfolioItems) get special treatment in the dashboard:

- **Derived Status**: Features automatically reflect their children's aggregate status. If any child User Story is "In Progress", the Feature shows as "In Progress" — even if Rally still says "Discovering". If all children are "Done", the Feature shows as "Done".
- **Raw State Preservation**: The original Rally state name (e.g., "Discovering", "In-Progress") is always visible alongside Overdeck's canonical state, so you can see both what Rally says and what Overdeck derives.
- **Shadow State Badges**: When shadow state differs from Rally's tracker state, cards show both states clearly: `🔗 Discovering → 👁 In Progress`.
- **Kanban Board**: Features render as rich cards with progress bars (`3/5 done, 2 active`) and expandable child story folders.
- **Mission Control**: Rally Features appear in the sidebar with child counts. Clicking a Feature shows its child stories with status indicators, assignees, and Rally state badges. The Sync button fetches Rally story statuses alongside GitHub/Linear discussions.

### Multi-Model Support

Overdeck supports multiple AI model providers through direct Anthropic-compatible endpoints (Kimi, GLM, MiniMax, MiMo, OpenRouter) and a built-in CLIProxy sidecar (OpenAI). Gemini models run only on the Antigravity harness. You can also use the [Pi harness](https://github.com/badlogic/pi-mono) for native multi-provider routing.

📋 **[Configuration file reference →](CONFIGURATION.md)**
🧠 **[Model recommendations →](MODEL_RECOMMENDATIONS.md)**

#### Supported Providers and Models

**Anthropic** (via Claude Code / Claude API)
- `claude-opus-4-6` - Most capable, best for planning and complex tasks
- `claude-sonnet-4-6` - Balanced performance and cost
- `claude-haiku-4-5` - Fast and cost-effective for simple tasks

**OpenAI**
- `gpt-6.2-sol` - Default OpenAI model
- `gpt-6.1-terra` - Middle tier
- `gpt-6-luna` - Fast and cost-effective
- `gpt-6.3-astra` - Most capable OpenAI model; the expensive slot of the OpenAI preset
- `gpt-5.6-sol`, `gpt-5.6-terra` - Previous generation; need an OpenAI API key

**Google (Gemini)**
- `gemini-4-neon` - Opus tier (default for Google opus-tier work); thinks up to xhigh
- `gemini-4-carbon` - Sonnet tier; Google's strongest reasoning model
- `gemini-4-hydrogen` - Haiku tier; fast and cost-efficient; thinks up to xhigh
- `gemini-helium` - Fast and cost-efficient; thinks up to xhigh
- `gemini-3.8-flash` - Fast tier
- `gemini-3.6-flash` - Fast tier
- `gemini-3.1-pro-preview` - Previous flagship

**Z.AI**
- `glm-5.4` - Default for the big and middle tier
- `glm-5.3` - Previous flagship
- `glm-5.3-flash` - Fast tier
- `glm-5.3-flashx` - Fast tier, higher speed
- `glm-5.2` - Previous flagship
- `glm-5.1` - Previous flagship

#### Configuration via Dashboard

1. Open the Overdeck dashboard and navigate to **Settings**
2. Configure **API keys** for external providers
3. Configure **models per agent type** (review, test, merge, planning)
4. Configure **models by task complexity** (trivial → expert)

**Configuration Files:**

| File | Purpose |
|------|---------|
| `~/.overdeck/config.yaml` | Global model settings, provider enable/disable |
| `~/.overdeck.env` | API keys and sensitive credentials |
| `.pan.yaml` | Per-project config (optional, overrides global; `.overdeck.yaml` still accepted with deprecation warning) |

**Security:** Restrict file permissions:
```bash
chmod 600 ~/.overdeck/config.yaml ~/.overdeck.env
```

**Environment Variables:** API keys are loaded from `~/.overdeck.env`:
```bash
# ~/.overdeck.env
KIMI_API_KEY="sk-kimi-..."
OPENAI_API_KEY="sk-..."
GOOGLE_API_KEY="AIza..."
ZAI_API_KEY="..."
QUANTUMLLAMA_API_KEY="ql-..."  # fictional benchmark provider, no live endpoint
```

These keys are used by both the Claude Code harness (routed through Anthropic-compatible endpoints) and the Pi harness (bridged as native provider env vars automatically).

In `config.yaml`, reference them with `$` syntax:
```yaml
models:
  providers:
    kimi:
      enabled: true
      api_key: $KIMI_API_KEY
```

### Register Projects

Register your local project directories with the plural `projects` command group:

```bash
# Register a project
pan projects add /path/to/your/project --name myproject

# Register with Rally project mapping
pan projects add /path/to/hsv3 --name "HSv3" --rally-project "/project/822404704163"

# List registered projects
pan projects list
```

The older singular `pan project` command group remains available as a
compatibility alias.

### Map Linear Projects to Local Directories

Configure which local directory each Linear project maps to. Create/edit `~/.overdeck/project-mappings.json`:

```json
[
  {
    "linearProjectId": "abc123",
    "linearProjectName": "Mind Your Now",
    "linearPrefix": "MIN",
    "localPath": "/home/user/projects/myn"
  },
  {
    "linearProjectId": "def456",
    "linearProjectName": "Overdeck",
    "linearPrefix": "PAN",
    "localPath": "/home/user/projects/overdeck"
  }
]
```

---

## Commands Reference

### Dashboard Commands

```bash
# Start dashboard (prefers Electron desktop app if installed)
pan up

# Start server + open in system browser (no Electron)
npx overdeck serve

# Stop dashboard (agents keep running)
pan down

# Drain every agent at a tool boundary, stop everything, report "Safe to reboot."
pan shutdown

# The same, then reboot the machine (Linux)
pan shutdown --reboot

# Restart dashboard
pan restart

# Check live runtime health of Overdeck services
pan health

# Check dependencies, installation, configuration, and broader diagnostics
pan doctor

# View dashboard logs
less ~/.overdeck/logs/dashboard.log
# Every hour, a log over 50 MB moves to <name>.1, which replaces the older copy.
# The audit logs (team-audit.jsonl, budget-audit.jsonl) are never rotated.
less ~/.overdeck/logs/dashboard.log.1
```

### Workspace Commands

```bash
# Create workspace for an issue
pan workspace create PAN-123

# List all workspaces
pan workspace list

# Destroy workspace
pan workspace destroy feature-pan-123

# Open workspace in terminal
pan workspace open PAN-123
```

### Agent Commands

```bash
# Check agent status
pan status

# View agent state, recent pipeline journal entries, and health
pan show PAN-123

# Read the agent's recent terminal output (either terminal backend)
curl -s "http://localhost:3011/api/agents/agent-pan-123/output?lines=200"

# Print a conversation's transcript path (N is the /conv/<N> id)
pan conv jsonl <N>

# Inspect raw agent runtime logs directly
less ~/.overdeck/agents/agent-pan-123/lifecycle.log
less ~/.overdeck/agents/agent-pan-123/spawn.log

# Send message to agent
pan tell agent-pan-123 "Your message"
pan tell 20260928-7563 "Your message"   # a conversation, by the name the dashboard shows

# Kill stuck agent
pan kill agent-pan-123
```

There is no `pan logs` command. The dashboard shows each agent's live terminal
and conversation on the issue view. From a shell, `pan show` gives the agent's
state and pipeline journal, and `/api/agents/:id/output` returns the recent
terminal text: it reads the pane through the selected terminal backend and
falls back to `~/.overdeck/agents/<id>/output.log`. For the full conversation,
`pan conv jsonl <N>` prints a conversation's transcript path. A work agent's
transcript path is recorded in `~/.overdeck/agents/<id>/sessions.json`.

### Issue Lifecycle Commands

```bash
# Start work agent for an issue
pan start PAN-123

# Reopen a completed issue for re-work
# Resets specialist states, removes from queues, updates STATE.md
# On GitHub, removes the labels of the finished round (merged, verifying-on-main, ...)
pan reopen PAN-123

# Reopen with an explicit reason
pan reopen PAN-123 --reason "Post-regression in auth flow"

# Reopen without confirmation prompt (e.g. in CI or scripts)
pan reopen PAN-123 --force

# Reset an issue destructively back to Todo
# Removes workspace, branches, and agent state
pan wipe PAN-123

# Signal that work is complete and ready for review
pan done PAN-123 -c "Brief summary of changes"
```

### Project Commands

```bash
# Add project
pan projects add /path/to/project --name myproject

# Add project with Rally project mapping
pan projects add /path/to/project --name myproject --rally-project "/project/822404704163"

# List projects
pan projects list

# Remove project
pan projects remove myproject
```

The singular `pan project` form is a compatibility alias.

### Skills Commands

Skill pack internals: [docs/SKILL-PACKS.md](SKILL-PACKS.md). User guide: [features/skill-packs.mdx](../features/skill-packs.mdx).

```bash
# Sync layered context and bundled skills to Claude Code
pan sync

# List skills with their effective on/off state and its source
pan skills
pan skills list --project <key> --issue <id>

# Turn a skill on, off, or back to inherit (global unless --project/--issue)
pan skills set <skill> on|off|inherit [--project <key> | --issue <id>]

# Skill packs: turn a whole pack or one pack skill on, off, or back to inherit
pan skills set --pack <id> on|off|inherit [--project <key> | --issue <id>]
pan skills set <pack>/<skill> on|off|inherit [--project <key> | --issue <id>]

# Load pack skills into a running conversation (self = this one); Claude Code loads them in place
pan skills add <conversation> [--pack <id>]... [--skill <pack>/<skill>]... [--off <pack>/<skill>]... [--restart]

# Register, update, inspect, and cache skill packs pinned to a commit
pan skills pack add <id> [url] [--ref <ref>] [--adapter plain|claude-plugin|deft-readonly|gstack-runtime] [--browser] [--yes]   # known packs default the url; pstack, tstack, sageox, atlassian, vite, motion, stitch, tanstack and the four video packs also default the ref
pan skills pack add gstack --ref main   # gstack runtime pack (needs bun)
pan skills pack add gstack --ref main --browser   # plus the browser runtime (asks twice)
pan skills pack add --group video   # every pack of a group (video: remotion, hyperframes, openmontage, video-use)
pan skills pack browser <id> [on|off] [--yes]   # build or remove gstack's browser, design and PDF runtime
pan skills pack update <id> [--ref <ref>] [--yes]
pan skills packages [--project <key> | --issue <id>] [--json]   # skills that come with the project's npm packages; loads nothing
pan skills pack add tanstack --project <key>   # confirm the skills of the installed TanStack packages (a person only)
pan skills pack add npm:<name or @scope/*> --project <key>   # the same for any other package
pan skills pack update tanstack --project <key>   # after an install changed their text
pan skills pack key <id>                          # save, replace or delete the API key a pack's server needs (hidden prompt)
pan skills pack list [query] [--json] [--offline]   # also prints known packs not added and the command that adds each
pan skills pack remove <id>
pan skills pack sync [id]
pan skills pack gc [--max-age-days <n>]

# Deft Directive: detection, ownership report, and managed mode (read-only toward the project)
pan skills deft status [--project <key>] [--json]
pan skills deft enable --project <key> [--yes]
pan skills deft disable --project <key>

# Run one issue on Deft Directive's pipeline
pan skills deft use <issue> [--start] [--json]
pan skills deft back <issue> [--json]
pan skills deft save <issue>
pan skills deft show <issue> [--json]
```

### Release Commands

```bash
# Verify that main is releasable
pan release check

# Create a stable release commit + tag locally
pan release stable --version 0.7.1

# Create a canary release commit + tag locally
pan release canary --version 0.8.0-canary.1

# Draft release notes from git history
pan release notes
pan release notes v0.7.0 HEAD
pan release notes v0.7.0 v0.7.1 --write .release/v0.7.1.md
```

Overdeck develops directly on `main`. Releases are intentional promotions by tag, not automatic publishes from every commit. GitHub Releases now use a structured body generated from these notes instead of the bare default compare-only text.

---

## Workspaces

Workspaces are Git worktree-based feature branches with optional Docker isolation.

### Creating Workspaces

```bash
# From Linear issue
pan workspace create MIN-123

# From GitHub issue
pan workspace create PAN-45
```

### Workspace Structure

```
~/.overdeck/workspaces/
└── feature-pan-123/
    ├── .planning/          # Planning state
    │   ├── STATE.md        # Current implementation state
    │   ├── tasks.json      # Task tracking
    │   └── decisions.log   # Planning decisions
    ├── src/                # Code (git worktree)
    ├── docker-compose.yml  # Optional Docker services
    └── CLAUDE.md           # Workspace-specific agent guidance
```

### Workspace URLs

Each workspace gets its own HTTPS domain:

```
https://feature-pan-123.localhost:3000     # Frontend
https://api-feature-pan-123.localhost:8080  # API
```

---

## Specialists

Dedicated agents for code review, testing, and merging.

### Specialist Types

| Type | Purpose | Trigger |
|------|---------|---------|
| **review-agent** | Code review | Agent signals work complete |
| **test-agent** | Run tests | Review passes |
| **merge-agent** | Merge to main | Tests pass |

### Specialist Workflow

```
Worker Agent completes work
         ↓
    Signals "done"
         ↓
Review Agent spawned
         ↓
   Provides feedback
         ↓
Worker fixes issues (if any)
         ↓
Test Agent spawned
         ↓
    Runs test suite
         ↓
Merge Agent spawned
         ↓
   Merges to main
```

📖 **[Complete specialist workflow →](SPECIALIST_WORKFLOW.md)**

---

## Skills

Universal SKILL.md format works across all AI tools.

### Skill Structure

```markdown
---
name: my-skill
description: What this skill does
triggers:
  - keyword1
  - keyword2
---

# Skill Instructions

Step-by-step instructions for AI agents...
```

### Creating Skills

```bash
# Create skill directory
mkdir -p ~/.overdeck/skills/my-skill

# Create SKILL.md
cat > ~/.overdeck/skills/my-skill/SKILL.md << 'EOF'
---
name: my-skill
description: Custom workflow
triggers:
  - deploy
---

# Deployment Workflow

1. Run tests
2. Build artifacts
3. Deploy to staging
EOF

# Sync to Claude Code
pan sync
```

### Using Skills

In Claude Code:
```
/my-skill
```

Skills are automatically available to all agents.

---

## Troubleshooting

### Dashboard Won't Start

```bash
# Check if ports are in use
lsof -i :3010
lsof -i :3011

# Kill conflicting processes
pan down
pkill -f overdeck
```

### HTTPS Certificate Issues

```bash
# Regenerate certificates
pan install --force-certs

# Or use HTTP instead
pan up --no-https
```

### Agent Sessions Not Appearing

```bash
# Check which agents are alive (either terminal backend)
pan status --json   # read each agent's `alive` and `livenessReason`

# Restart dashboard
pan restart

# Check agent state and recent pipeline journal entries
pan show PAN-123

# Read the agent's recent terminal output
curl -s "http://localhost:3011/api/agents/agent-pan-123/output?lines=200"

# Check detailed start/resume lifecycle events
less ~/.overdeck/agents/agent-pan-123/lifecycle.log

# Check detached spawn stdout/stderr if start was requested but no session appeared
less ~/.overdeck/agents/agent-pan-123/spawn.log
```

Agent state is derived, not stored ahead of time. Overdeck writes an agent's state only after its terminal-backend session exists, so there are no placeholder rows: an agent that never reached Herdr (or tmux) does not appear at all, and a later `pan start` starts it fresh. Whether a listed agent is alive comes from the backend (the session, a live pane, and the harness process in that pane), not from a stored status. `pan status --json` gives each agent's `alive` and `livenessReason` from the backend. To look at the backend directly, run `herdr --session overdeck agent list` on Herdr (the default), or `tmux -L overdeck list-sessions` with `terminal.backend: tmux` or for legacy tmux agents.

When a start was requested but no agent appeared, `lifecycle.log` shows how far it got: `agent.start_requested`, then either a refusal (`agent.start_blocked`, `agent.start_in_flight_blocked`, `agent.start_refused_dirty_workspace`) or `agent.work_spawn_requested`, and `agent.start_spawn_failed` if the spawn failed. `spawn.log` holds the stdout and stderr of the detached `pan start <id> --local` that the dashboard launches. Transcript lookups never create an agent folder (PAN-6316): an id that never ran leaves nothing under `~/.overdeck/agents/`, and a folder holding only a `transcript resolution: failed` line in its `lifecycle.log` comes from before this fix.

On the default Herdr backend, a harness that exits leaves its pane open at a shell prompt. `pan status` reports that agent as dead (`pane-dead`) even though `herdr agent list` may still show the pane, and stopping the agent closes it. See "Stopping an agent" in [TERMINAL-BACKENDS.md](TERMINAL-BACKENDS.md).

### Git Worktree Issues

```bash
# List worktrees
git worktree list

# Prune stale worktrees
git worktree prune

# Remove specific worktree
git worktree remove feature-pan-123
```

### Node-pty Build Failures

If node-pty fails to install:

```bash
# Install build tools (macOS)
xcode-select --install

# Install build tools (Ubuntu/Debian)
sudo apt-get install build-essential python3

# Install build tools (Fedora/RHEL)
sudo dnf install gcc make python3

# Rebuild
npm rebuild node-pty
```

### Linear Integration Issues

```bash
# Verify API key
echo $LINEAR_API_KEY

# Test Linear connection
curl -H "Authorization: Bearer $LINEAR_API_KEY" \
  https://api.linear.app/graphql \
  -d '{"query": "{ viewer { id name } }"}'
```

### Docker Networking Issues

```bash
# Check Traefik status
docker ps | grep traefik

# Restart Traefik
docker restart overdeck-traefik

# Check DNS resolution
ping feature-pan-123.localhost
```

### Skill Sync Issues

```bash
# Force sync
pan sync --force

# Verify skill installation
ls ~/.claude/skills/

# Check Claude Code picks up skills
claude config --list-skills
```

---

## Advanced Topics

### Remote Workspaces

Overdeck supports remote workspace execution via exe.dev:

```bash
# Create remote workspace
pan workspace create PAN-123 --remote

# Connect to remote session
pan workspace connect feature-pan-123
```

📖 **[Remote workspace guide →](PRD-REMOTE-WORKSPACES.md)**

### Custom Work Types (removed)

`~/.overdeck/work-types.yaml` and work-type model routing were removed with the
work-type router (PAN-1048). Nothing reads that file. Set models per role with
`roles.<role>.model` and `workhorses`; see
[CONFIGURATION.md](CONFIGURATION.md#removed-presets-work-type-overrides-thinking-levels).
[WORK-TYPES.md](WORK-TYPES.md) is kept for history only.

### Heartbeat Monitoring

Configure Claude Code hooks for real-time agent monitoring:

```json
// ~/.claude/hooks.json
{
  "on_tool_result": "~/.overdeck/hooks/heartbeat.sh"
}
```

The heartbeat hook updates agent status in real-time on the dashboard.

---

## Desktop App

The Overdeck desktop app wraps the dashboard in a native Electron window with system tray integration, native notifications, and automatic server embedding.

### Installation

- **Linux**: Download the `.AppImage` from the releases page. `pan up` detects it automatically when the AppImage, or a symlink to it, is at `~/.local/bin/overdeck`, `~/.local/share/applications/overdeck`, `/usr/local/bin/overdeck` or `/opt/overdeck/overdeck`, or is named `Overdeck*.AppImage` in `~/Applications/` (checked in that order). A script such as the `overdeck` CLI at those paths is skipped.
- **macOS**: Open the `.dmg` and drag `Overdeck.app` to `/Applications/`. `pan up` launches it automatically.

### Key Features

| Feature | Description |
|---------|-------------|
| **System Tray** | Color-coded status indicator (green/yellow/red) + context menu |
| **Native Notifications** | Per-event-type toggles (input needed, stuck agents, merge failures, etc.) |
| **Auto-start** | Launch at login with a gentle nag flow (up to 5 reminders) |
| **Cmd+K Palette** | Command palette for quick actions and workspace navigation |
| **Desktop Settings** | Settings → Desktop App section for tray, notifications, and auto-start config |

### Command palette conversation search

Conversation results in the Cmd+K palette are one row per conversation, labelled by
its title, with the best-matching excerpt and a hit count. The search covers the
transcripts of every harness; a line above the results names each harness that is
not fully indexed, with the reason. The order is: an exact title first, then matches
in message text or title words before matches only in file paths or code, active
before archived conversations, and those you started before those of agents. Archived
conversations are marked **archived**. Title matching works even when conversation
search indexing is off. Keyword and title matches still return when semantic search
is slow or the embedding provider fails, and the palette shows
"Search timed out after 10 s. Try again." if no answer arrives within 10 seconds.
Open **Conversations** for **Started by** and **Sort by**. The server breaks ties by
match strength for **Best match** (the default) and by latest matching activity for
**Newest first** (`sort=recent`). A match loses half its strength every 30 days.
**Name** sorts up to 50 local matches by title before showing the first 15.
See [Which conversations are searched](../features/conversations.mdx#which-conversations-are-searched)
for the folders each tool searches.
See [DESKTOP-APP.md#cmdk-command-palette](DESKTOP-APP.md#cmdk-command-palette).

### `pan up` Electron Detection

`pan up` checks for the desktop app before starting the server:

1. Linux, in this order: `~/.local/bin/overdeck`, `~/.local/share/applications/overdeck`, `/usr/local/bin/overdeck`, `/opt/overdeck/overdeck`, then `~/Applications/Overdeck*.AppImage`. Each must be the app itself or a symlink to it (an ELF file); a script such as the `overdeck` CLI is skipped.
2. macOS: `/Applications/Overdeck.app`
3. Windows: `%LOCALAPPDATA%\Programs\Overdeck`

If found, it spawns the app detached and exits — the desktop app handles server startup internally. If not found, `pan up` starts the server normally.

### Browser-Only Mode

To skip Electron and use the system browser instead:

```bash
npx overdeck serve
```

This starts the server and opens it in your default browser as soon as the dashboard answers. Useful on headless servers or if you prefer the browser experience.

📖 **[Full desktop app reference →](DESKTOP-APP.md)**

---

## Getting Help

- **Documentation**: [CLAUDE.md](../CLAUDE.md) topic index
- **Issues**: [GitHub Issues](https://github.com/eltmon/overdeck/issues)
- **Discussions**: [GitHub Discussions](https://github.com/eltmon/overdeck/discussions)

---

<div align="center">
<p><strong>Made with ❤️ by the Overdeck team</strong></p>
<p><a href="https://github.com/eltmon/overdeck">GitHub</a> · <a href="https://www.npmjs.com/package/@overdeck/core">npm</a> · <a href="INDEX.md">Documentation</a></p>
</div>
