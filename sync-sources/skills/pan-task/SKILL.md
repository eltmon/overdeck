---
name: pan-task
description: "pan task <verb> <issue> — claim and complete xBRIEF checklist items"
triggers:
  - pan task
  - claim task
  - complete task
allowed-tools:
  - Bash
---

# pan task

Run the requested task command now. Task state belongs to one issue's xBRIEF checklist, recorded in `.pan/continues/<issue>.xbrief.json` in the project repo (or the configured plan-home repo for polyrepo projects) — never a tracker or pipeline record.

```bash
pan task next PAN-123
pan task show PAN-123 PAN-123-a
pan task show PAN-123 PAN-123-a --brief
pan task claim PAN-123 PAN-123-a
pan task claim PAN-123 PAN-123-a --steal
pan task push PAN-123
pan task done PAN-123 PAN-123-a
pan task done PAN-123 PAN-123-a PAN-123-a.ac1 PAN-123-a.ac2
pan task done PAN-123 PAN-123-r PAN-123-r.ac1 --evidence findings/PAN-123-r.md
pan task done PAN-123 PAN-123-d --result "Keep SQLite; Postgres adds ops for no gain"
pan task block PAN-123 PAN-123-a
pan task block PAN-123 PAN-123-a --on PAN-120 '#4444'
pan task unblock PAN-123 PAN-123-a
pan task cancel PAN-123 PAN-123-a
```

`block --on <ref>...` also records which issues or PRs the item waits on (issue IDs,
`#N`, `owner/repo#N`, GitHub PR URLs; comma-separated values work too), and Overdeck
wakes the agent with a `BLOCKERS MERGED` message once all of them merge. Run it for
every item parked on other work; a comment alone wakes nobody. `unblock`/`cancel` only
flip the item's status in the continue file. There is still no `--reason` flag or
free-text note field; say why in the issue/PR conversation if a reason is worth
recording.

`pan task claim` records the claim in the continue file. Commit exactly one xBRIEF item at a time with the commit trailer `Item: <item-id>`, and push it immediately with `pan task push <issue>` — before running `pan task done`. An unpushed item can be lost before Overdeck can see it.

`pan task push <issue>` pushes the issue's own branch (`feature/<issue>` or `strike/<issue>`) in every repository of the workspace to `origin` and sets its upstream. It never pushes `main` or the target branch and never forces. In an isolated agent the dashboard runs it on the host, so it works for ssh remotes that the sandbox cannot reach (PAN-6131). It holds a push that would carry only bookkeeping commits (`.pan/**`, `.overdeck/memory/**`), prints `held`, and exits 0; the next code push or `pan done` carries them, and `pan task done` does not ask for them to be pushed (PAN-6114). Once the issue's PR is open, every push restarts its CI, so push several fixes together.

When the project keeps its tickets in another repository than its code (`issues_repo`), the ticket is private. `pan task push` first compares each unpublished commit with the ticket and refuses all of them when one has its text (PAN-8090). Run the `git reset --soft <commit>` that it prints, commit again in your own words with the same `Item:` lines, and push. `git push` is refused there. For a strike the push also opens the pull request and prints its address; do not run `gh pr create`.

`pan task claim` refuses (exit 1, nothing written) when a running agent already holds the item, or holds another item whose `files_scope` overlaps it — a low-confidence `files_scope` on either side counts as overlap. A worker that gets refused should run `pan task next` and pick a different item, never retry with `--steal`. `--steal` overrides both refusal kinds and is for the foreman or the operator only, when the other holder is known stuck or gone.

When the plan states what the item owns or shares (PAN-7864), `pan task claim` prints those lines after the status line, and `--json` returns them in `boundaries`. Build what the item owns, leave alone what it does not, and use the text of a shared interface exactly. On a `CONFLICT` line, stop and report it before you build that part.

`pan task show <issue> <item> --brief` prints the generated worker brief of the item: the action, the acceptance criteria, the blockers and the same ownership lines. Put it unchanged into a dispatch prompt. It cannot be combined with `--json`.

`pan task done <issue> <id>...` takes one or more ids. Each id needs its own body line `Item: <id>` on a commit of the pushed feature branch, so put the item's line and one `Item: <item>.acN` line per acceptance criterion on the item's commit. That commit must be one of the issue branch's own commits — a commit already on the target branch does not count, even when it carries the same id. The command checks every id first. If any id lacks its line, or the branch is not pushed, it records nothing and names each failing id. When none of a searched root's commits can be told apart from the target branch's because its `origin/<target branch>` ref is missing, the command refuses and names the missing ref; run `pan sync-main <issue>` to fetch it. Otherwise it records every id and commits the continue file once.

An item closes in one of three ways (PAN-7128):

- **A pushed commit** (the default): the `Item: <id>` line on a commit of the pushed branch, as above.
- **A local commit**, when the project sets `push_policy: operator` in `projects.yaml`: only the operator pushes the branch, so the same `Item: <id>` commit closes the item while it is local. HEAD must be on the issue branch. The row prints `done, not pushed`, and the status lives in `<OVERDECK_HOME>/local-plans/<ISSUE>/`, outside the repository, so the operator's squash cannot reopen it.
- **Evidence, with no commit**, for an item whose kind is `research` or `decision` in the approved plan: pass `--evidence <path>` (an existing, non-empty file, resolved against the current directory and then the workspace; its absolute path is stored) or `--result "<text>"` (1 to 4000 characters), not both. Its acceptance criteria inherit the kind.

The kind comes from the approved plan, never the workspace copy, and only planning sets it. A research or decision id without a flag is refused, and so is a flag when no id is commitless. One call may mix kinds: the flag closes the commitless ids and the others still need their commits; if any id fails, nothing is written.
