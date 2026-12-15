---
name: pan-knowledge
description: "pan knowledge <id> — spawn a knowledge agent to maintain the project's Open Knowledge Format (OKF) bundle"
triggers:
  - pan knowledge
  - knowledge agent
  - okf agent
  - run okf
  - knowledge sync
  - knowledge study
  - knowledge retro
  - knowledge open
allowed-tools:
  - Bash
  - Read
---

# pan knowledge

Run the command now:

```bash
pan knowledge <issue-id>
```

## Usage

```
pan knowledge PAN-123                        # Sync project knowledge
pan knowledge PAN-123 --focus "auth flow"    # Study a topic, then sync
pan knowledge PAN-123 --retro                # Capture retro knowledge, then sync
pan knowledge PAN-123 --model claude-sonnet-5  # Override the knowledge role model
pan knowledge PAN-123 --effort high          # Raise reasoning effort for the agent
pan knowledge open                           # Open this project's OKF bundle in the viewer
pan knowledge open --no-install --no-browser # Never install or launch a browser
pan knowledge open --native                  # Overdeck's own read-only viewer: no install, runs until Ctrl-C
```

## What It Does

`pan knowledge <id>` spawns a dedicated knowledge agent that maintains the
project's OKF bundle (`<project>-knowledge` by default). The agent reads
`roles/knowledge.md` for its contract and writes only to the knowledge
repository. Each write ends with `okf.py commit`, which follows the bundle's
`write_mode`: `direct` (the default) commits on the current branch, `branch`
commits on a new branch, and `pr` opens a PR. The agent never pushes a
`direct` or `branch` commit, merges code, transitions the implementation
issue, or runs `pan done`.

The agent runs a sequence of `/okf` commands depending on the flags you pass:

- No flags: run `/okf sync`.
- `--focus "<topic>"`: run `/okf study "<topic>"`, then `/okf sync --topic "<topic>"`.
- `--retro`: run `/okf retro`, then `/okf sync`.
- Both flags: study, retro, then sync scoped to the topic.

`/okf sync` updates only pages that cite `repo:<path>@<sha>` code or a
captured source. An OKF v0.1 bundle has neither, so use `--focus` there until
the bundle is migrated with `code_repo` set.

The command first tries to ensure `mnemos` is available on `PATH` (installing it
on demand if necessary) and ingest the resolved bundle. The `/okf` skill searches
with its own index and uses mnemos only when the bundle's `.okf/config.yml` sets
`search.backend: mnemos`, so a failed mnemos install does not stop the agent.

`pan knowledge open` resolves the current project's bundle through
`projects.yaml` or `.okf.yml`, progressively installs the separately licensed
`@inkeep/open-knowledge` program when needed, starts or reuses a verified viewer
against a disposable snapshot, and opens the URL. Viewer edits never touch the
canonical bundle. Use `--no-install` to require a preinstalled `ok` binary and
`--no-browser` to print the URL without launching a browser. `--native` needs no
setup: it serves the bundle with Overdeck's own read-only wiki viewer until Ctrl-C
(`--port <port>` sets its port), and `npx @overdeck/okf <path>` does the same
outside a project.

## When to Use

- After merging a feature to capture knowledge that would have helped the work
  (`pan knowledge <id> --retro`).
- Before starting a focused feature to document current behavior
  (`pan knowledge <id> --focus "<topic>"`).
- When code or docs change and the knowledge bundle needs a routine update
  (`pan knowledge <id>`).

## Configuration

The knowledge agent resolves the OKF bundle in this order:

1. `projects.yaml` `knowledge_repo:` for the project.
2. `.okf.yml` `bundle:` in the code repository root.

If neither is configured, the command errors with instructions to run
`/okf init` first.

## See Also

- `/okf` skill — the standalone OKF command reference
- `roles/knowledge.md` — the knowledge agent's role contract
- `pan start <id>` — spawn an implementation agent for the same issue
