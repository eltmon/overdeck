---
name: pan-resources
description: "Show RAM usage by agents, conversations, and system processes — model breakdown, workspace agents, orphan detection"
triggers:
  - pan resources
  - system resources
  - ram usage
  - memory usage
  - how much ram
  - agent memory
  - resource usage
allowed-tools:
  - Bash
  - Read
---

# System Resource Inventory

Run `pan resources` to get a full breakdown of RAM usage across all Overdeck-managed processes.

```bash
pan resources
```

This shows:
- **System RAM/swap** — total, used, available, with color-coded severity
- **Model breakdown** — count and total RAM per AI model (claude-opus, sonnet, kimi, mimo, etc.)
- **Workspace agents** — each running agent with issue ID, role (work/planning/review/test/merge), model, RAM, and start time
- **Conversations** — count, total RAM, oldest, and archival recommendation for old conversations
- **Orphaned processes** — Claude processes NOT tracked by Overdeck (the real bug signal)
- **Other heavy processes** — Chrome, Vite, Java, TTS, Playwright, etc. over 100 MB

## JSON output

For machine consumption:

```bash
pan resources --json
```

## Interpreting results

- **Orphaned processes** (red warning) mean a Claude process is running but not tracked by any conversation or workspace agent. This indicates a bug in lifecycle management.
- **Archival recommendation** shows how many conversations are older than today and how much RAM archiving them would free.
- The 3-4 agent ceiling on 64 GB RAM means you should keep workspace agents + conversations below ~15 GB total.

## Act on agents

Three verbs stop or release what the dashboard's Resources page shows. They go through the same confirmation door as the page's buttons:

```bash
pan resources stop <target>          # stop a live agent or conversation
pan resources release <target>       # release one finished session
pan resources release-finished       # release every finished session
```

- `<target>` is a pane id, an agent id or a conversation name. A target the Resources page does not show is refused.
- Without `--yes` a verb prints what would happen (targets, refusals, the memory it frees) and changes nothing. Add `--yes` to run it.
- `--json` prints the preview, or with `--yes` an object with `preview` and `execute`.
- Stop keeps the workspace and branch, like `pan kill`. It stops the issue's Docker stack only when no other agent of the issue still has a pane.
- Release never touches a Docker stack. Transcripts are always kept.
- Finished sessions are agents of merged or closed issues that wait at their prompt.
- An agent of an issue whose merge run is in progress is refused, at the preview and again when it runs. If the merge queue or the issue's pipeline journal cannot be read, the agent is refused too.

## Reclaim disk

These verbs run the Resources page's disk reclaim buttons through the same confirmation door. Each one previews until you add `--yes`:

```bash
pan resources prune-volumes          # remove anonymous Docker volumes no container uses
pan resources prune-images           # remove Docker images no container uses
pan resources prune-build-cache      # remove Docker build cache no build uses
pan resources delete-venv <target>   # delete a merged or closed issue's workspace .venv
pan resources remove-kept-volume <target>  # delete a volume that a clean-up kept for its data
pan resources clean-npm-cache        # run npm's own cache clean
pan resources clean-bun-cache        # run bun's own cache clean
pan resources clean-uv-cache         # run uv's own cache clean
```

- The commands they run: `docker volume prune -f` (anonymous volumes only; named volumes are kept), `docker image prune -a -f` and `docker builder prune -a -f`.
- The preview names the command, the bytes it frees and what is kept. The bytes are what the command frees, not the size `du` reports.
- `--json` prints the preview, or with `--yes` an object with `preview` and `execute`.
- A target must be on the Resources page's disk breakdown. Protected paths (harness transcripts, `~/.overdeck/agents`, the restic cache, each project's `.pan/`) are never targets.
- A prune is refused while the dashboard cannot read Docker.
- The cache verbs run `npm cache clean --force`, `bun pm cache rm` and `uv cache clean`. Each is offered only when its tool is on the dashboard's PATH. Packages download again when needed, and an install running at that moment may fail and need a retry. The bytes shown count only cache files no workspace hard-links, because only those are freed.
- After a clean-up a Docker volume that may hold data, such as a database, stays for 7 days. One that belongs to no issue or to no registered project stays until somebody removes it. `remove-kept-volume` takes its name or entry id and deletes it earlier. The data is gone for good, so run it only when the operator asks for that volume. It is refused while a container uses the volume.
- `delete-venv` takes the breakdown entry id, the issue id or the `.venv` path. It deletes only `<workspace>/.venv` of a merged or closed issue, and it is refused while the issue has a live agent or a merge run, or when the path is a symlink or lies inside a protected root.
