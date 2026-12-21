---
name: pan-catch-up
description: "Workflow: catch up and consolidate only the conversation you are in and the conversations, workers, issues and pull requests it started. Maps the tree with pan conv tree, leaves running nodes alone, verifies each child's open commitments against live state, drops finished work or continues it, archives finished children and reports a ledger. Use pan-consolidate-conversations for the whole project."
triggers:
  - pan catch up
  - catch up this conversation
  - catch me up on this conversation
  - consolidate this conversation's children
  - tidy this work stream
allowed-tools:
  - Bash
  - Read
---

# pan-catch-up

Adapted from t3dotgg/tstack skills/catch-up (MIT). Ideas restated, not copied.

This skill brings the operator back into one work stream: **this conversation and
its children**, never the project. It maps everything this conversation started,
checks each piece of open work against what is true now, ends the work that is
finished or no longer needed, takes over the work that is still open, archives the
child conversations that are done, and reports what changed. For every
conversation in the project, use `pan-consolidate-conversations` instead.

## Rules

- Never merge. Never deep-wipe. Never rebase or force-push. The merge door and the
  review pipeline own a PR's head and its landing.
- Never close a PR or issue the tree did not open. A PR counts as opened by the
  tree only when its tree link has `source: "created"`, or a tree transcript shows
  the `gh pr create` call that printed its URL. An issue counts only when a tree
  transcript shows the `gh issue create` call that printed its URL.
- Never archive a `self` node, an ancestor, or a system conversation
  (`system: true`). The `self` nodes are this conversation: the root and its
  `/clear` chain, which share this terminal session. Ancestors never appear in the
  tree. Linked entries live on another machine: list them, and never read or
  archive them.
- Stop resources only by recorded handle. Stop a worker only with the MCP tool
  `task_cancel` (`workerId` set to the exact worker id), and only after its newest
  report is `done` or `failed`. If the tool refuses, list the worker as left
  running. Never use `pan kill` here: it records a pause on the issue and can stop
  the workspace's Docker stack. Stop a process only by a PID that a tree transcript
  recorded, and only after `ps -o args= -p <pid>` shows the recorded command line.
  Never stop anything by port, process name or pattern.
- Close an issue only when the tree opened it and it has no workspace (no
  `workspaces/feature-<id>` directory in its project). Otherwise ask the operator.
  Closing an issue whose branch merged lets the close-out reaper delete its
  workspace, untracked files included.

## Steps

### 1. Map the tree

```bash
pan conv current --json
SCRATCH=$(mktemp -d "$HOME/.overdeck/tmp/catch-up-XXXXXX")
pan conv tree --json > "$SCRATCH/tree.json"
```

Read `conversations`, `workers`, `linked`, `issues`, `pullRequests`, `missing` and
`warnings`. Each conversation has a `relation` (`root`, `clear-chain`,
`clear-continuation`, `handoff`, `successor`, `lane`, `critic`, `started`), a
`depth`, a `treeParent` and a `self` flag. Report every `missing` pointer and every
`warnings` cycle in the ledger.

### 2. Decide what is running

For every conversation whose `state` is not `archived`, apply both checks from
`pan-consolidate-conversations` step 3: the transcript tail shows the conversation
mid-turn, or the harness process has live children (find it by its session id).
`state` and `isWorking` alone never prove a conversation idle.

Workers with `state: "running"` and issues whose `agent.state` is `"running"` are
running too. Leave every running node alone, and name each one with the reason
you found.

### 3. Digest each child conversation

For each child conversation (not the root) whose `transcript.status` is `"ok"`, run
the digest script from `pan-consolidate-conversations` step 4 with
`transcript.path`. A conversation whose transcript is `"not-scanned"` or `"expired"`
is listed as not digested.

List its pending commitments: follow-ups it promised, waits on deploys or
approvals, agents it was steering, and operator questions nobody answered.

### 4. Verify every commitment against live state

A transcript can be hours or days old. Check each commitment before you adopt it:

- `pan show <issue> --json` for a pipeline issue: its derived `state`,
  `attention` and `pr` fields (`pr.reviewState`, `pr.checks`, `pr.mergeable`).
- `gh pr view <url> --json state,mergedAt,closedAt`, once per PR that no pipeline
  issue owns. Never start a watch and never repeat the read.
- `pan flywheel status --json` when the Flywheel owns the issue.
- The newest decisive CI run on `main` for a claim about main.
- `/api/health` `buildCommit` for a claim about a deploy.

Never repeat a stale transcript claim. Say what is true now and how you know.

### 5. Group into work streams

A work stream is one issue, with its PRs, its workers and the conversations whose
`issueId` or `launchedIssues` name it. A conversation's commitments that name no
issue are a work stream of their own.

### 6. Decide DROP or CONTINUE per stream

DROP a stream only on clear evidence: every tree PR for it is merged or closed,
the problem is fixed on `main`, or newer work supersedes it (name the issue or PR
that supersedes it). Otherwise CONTINUE. When in doubt, CONTINUE.

- **DROP:** close the tree's own open PRs and obsolete issues (the opened-by-tree
  rule above) with a one-line reason. Stop the stream's idle workers that have
  reported, with `task_cancel`. Then mark the stream's finished child
  conversations for archive. A pipeline issue (one with an `agent`) whose PR is
  still open is never dropped by this skill: ending live pipeline work is the
  operator's decision, so carry it to the operator as a question.
- **CONTINUE:** adopt the open commitments into this conversation. For a pipeline
  issue use the Overdeck verbs: `pan sync-main <issue>` when the branch is behind
  `main`, `pan tell <agent-id> "<message>"` to steer the work agent, and
  `pan review restart <issue>` when review must run again. Then do the next step
  that is this conversation's to do.

### 7. Archive

Archive each finished child conversation that is not running:

```bash
pan conversations archive <name>
```

It calls the same route as the dashboard menu, so the dashboard must be up.
Archive one conversation first to prove the call works, then the rest. Two rows can
share one terminal session (a `/clear` pair): archive the superseded row first.

Then run `pan conv tree --json` again and confirm that only `self` nodes, running
nodes and linked entries are still unarchived.

## Report

Start with a ledger, one row per conversation, worker, linked entry and issue:

| Node | What it owned | State now | What this conversation owns now |
| --- | --- | --- | --- |

Then, for each stream you continued, a summary the operator can read in 15
seconds, with no commit logs:

- **What this is:** one sentence.
- **Where it's at:** one sentence, from the live checks.
- **What's left:** one to three bullets.
- **Next step:** your recommendation first.

Then list the running nodes you left alone, and the operator decisions you carry
forward as questions. End by saying that any archived row comes back with
`pan unarchive-conversation <name>`.

## See also

- `pan-consolidate-conversations` — the same work for every conversation in the project.
- `conv-lookup` — read one conversation in depth.
- `unarchive-conversation` — undo an archive.
- `pan-handoff` — hand this conversation to a fresh one.
