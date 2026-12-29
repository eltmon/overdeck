---
name: pan-handoff
description: "pan handoff <conv> — agent-authored conversation handoff that spawns a new conversation. Keep the focus short and steering; the hard cap is 10000 characters. Pass --title to name the successor. --fresh starts a clean conversation with no summary and no parent link."
triggers:
  - pan handoff
  - hand off conversation
  - agent handoff
  - context handoff
  - fork with handoff
allowed-tools:
  - Bash
  - Read
---

# pan handoff

Create a new conversation seeded by a handoff document written by the live source agent.

## Quick command

```bash
pan handoff [conv] [focus text...]
```

The trailing text after the conversation reference becomes the focus — no flag required.

> Keep the focus short and steering; do NOT pack backstory/context into it — the author reads the full source transcript for that, and long briefs belong in a file the focus points at. The hard cap is 10,000 characters (multi-line is fine; PAN-3737) — a longer focus is rejected with `Fork request rejected: focus must be 10000 characters or fewer` and no conversation is created.

## Where to run it, and where the successor lives

Two separate directories are involved, and each has its own rule:

- **Run the command from your project directory** (the directory your session was launched in). Do NOT `cd` into the `--cwd` target, a `/tmp` brief directory, or any other path first — `--cwd` is where the *successor* will live; you never need to stand there. Sandboxed harnesses (e.g. codex `workspace-write`) block network and non-workspace writes for commands run from untrusted directories. The failure signature is `attempt to write a readonly database` followed by `Could not reach the Overdeck dashboard at http://127.0.0.1:3011 … (fetch failed)` **while the dashboard is actually up** — if you see that pair, re-run from your project directory (PAN-3735).
- **`--cwd` must be an absolute path to an existing directory under your home directory or inside a registered project. It needs no Git.** The server rejects violations and creates no conversation: a path outside both, such as `/tmp/...`, fails the containment check (`Invalid cwd`), a relative path like `../worktree` fails the absolute-path check (the CLI does not resolve it for you), a not-yet-created directory fails the existence check. A `--cwd` that resolves (symlinks followed) to a project's primary checkout is refused too, with `Invalid cwd: <path> is the primary checkout of <project>; use a worktree` — `--allow-primary` overrides this, but only for an operator shell or operator conversation, never an agent session. The reliable recipe is an isolated worktree: `git -C <repo> worktree add -b hoff/<slug> "$HOME/hoff-<slug>-wt" main`, put any brief files in it, then pass it as `--cwd`.

## Handing off the conversation you are in (the common case)

**If you are an agent inside a conversation and want to hand off *your own*
conversation, omit `<conv>` — or pass `self`.** Do NOT run `pan conv scan`,
`pan conv list`, or `pan conv show` to "find yourself" and then guess an id.
That scan-and-guess pattern picks the wrong source (PAN-1520); the command
identifies your conversation deterministically from the session you are running
in.

```bash
pan handoff                              # hand off this conversation, no focus
pan handoff self wire the Stripe webhook # hand off this conversation, with focus
```

Because focus text is positional, prefer the explicit `self` token whenever you
pass focus — a bare first word like `pan handoff continue the wiring` is
interpreted as a *conversation reference* named "continue", not focus. `self`
removes the ambiguity.

If you want to know which conversation you are resolved to, run `pan conv current`
(alias `pan conv whoami`). It prints the deterministic answer with no guessing.

Self-detection works for non-Docker `claude-code` conversations. If it cannot
resolve (run outside a conversation, or a Docker workspace), the command errors
and asks for an explicit `<conv>` — it never falls back to a guess.

## Usage

```bash
pan handoff                              # hand off the conversation you are in
pan handoff self continue the API wiring # same, with focus
pan handoff 42
pan handoff source-conv continue the API wiring
pan handoff source-conv --model claude-sonnet-4-6
pan handoff source-conv --effort low cheap follow-up
pan handoff source-conv --harness pi
pan handoff source-conv --cwd /home/you/Projects/project/workspaces/feature-pan-123
pan handoff source-conv --cwd /home/you/Projects/isolated-worktree --project mind-your-now
pan handoff source-conv --model claude-opus-4-7 wire the Stripe webhook into checkout
pan handoff source-conv --author external --author-model claude-haiku-4-5 cheap clean handoff
pan handoff source-conv --author source uses-source-agent-and-pollutes-its-context
pan handoff source-conv --issue PAN-1234 continue the API wiring
pan handoff self --issue PAN-1234 --role review "review the PR"
pan handoff source-conv --title "Checkout webhook repair" continue the API wiring
```

## Project and issue association

Use `--project <key-or-name>` when the successor runs from a `--cwd` outside the registered project's directory, such as an isolated worktree. The `--cwd` value must be an absolute path to an existing directory under your home directory or inside a registered project (see "Where to run it, and where the successor lives" above). The explicit project wins over the source association; without the flag, the successor inherits the source conversation's project. Unknown projects reject the request and create no conversation.

Use `--issue <id>` to attach the new conversation to a specific issue (e.g. `PAN-1234`). The flag is validated; an invalid ID rejects the request and creates no conversation. When `--issue` is omitted, the new conversation inherits the source conversation's issue association, if any. With `--issue` and no `--cwd`, the new conversation starts in the issue workspace (`workspaces/feature-<issue>`) when it exists.

Use `--role <role>` to set the new conversation's pane role: `conversation` (the default), `work`, `review`, `test` or `plan`. A handoff with `--issue` and `--role review` appears as that issue's Review row in the dashboard; without `--role` it is an issue-scoped conversation. The role sticks across every respawn and resume of that conversation.

Use `--effort <level>` to set the new conversation's reasoning effort: `low`, `medium`, `high`, `xhigh` or `max`. Without the flag, the successor inherits the source conversation's effort (clamped to the new model when it differs). The server validates the value; an invalid level is rejected.

## Skills for the new conversation

Use `--skill <name>` (repeatable) to turn a skill on for the successor only — a native skill name, or a pack skill id `<pack>/<skill>` (e.g. `mattpocock/grilling`). Use `--pack <id>` (repeatable) to turn on every non-opt-in skill of a cached skill pack for the successor only. Both apply to the new conversation's own skill layer: the successor inherits the source's skill map, then these entries win on top of it. Nothing is written to any global, project, or issue skill setting.

```bash
pan handoff self --skill grilling continue the refactor
pan handoff self --pack mattpocock wire the Stripe webhook
```

An unknown skill name, an unknown pack id, or a pack that is not cached (`pan skills pack sync <id>`) rejects the request before any conversation is created.

## Hold the new conversation

Use `--hold` to create and launch the successor without sending the kickoff — the operator inspects it before it starts working (useful on a recorded stream, or to edit the brief first):

```bash
pan handoff self --hold Read .pan/handoff-brief.md FIRST and follow it exactly.
```

The successor's session comes up and the dashboard composer shows a waiting notice with the kickoff text already in it; pressing Send there starts it. From the terminal, run `pan handoff start <conv>` (id or name) instead:

```bash
pan handoff start 371
```

This sends the held kickoff exactly once. A second `pan handoff start` on the same conversation — or any attempt on a conversation that was never held — exits 1 with "No held kickoff: the conversation was already started or was never held".

## Fresh start

Use `--fresh` when you want a clean conversation that only borrows the source's defaults (project, cwd, model, effort) — not its context. No handoff document is authored, no summary is generated, the source transcript is never read, and the successor has no parent link. The focus becomes the successor's first message, instead of being handed to an author. As with every handoff, Overdeck adds one note: open pull requests on `feature/<issue>` or `feature/<issue>-<anything>`, because no other branch is reviewed. A focus that starts with `/` gets no note, and neither does a successor in a folder where no pull request can come from: one without Git that is not in a polyrepo project.

```bash
pan handoff self --fresh build a new Dwarf Fortress fort
pan handoff 2185 --fresh --model claude-haiku-4-5 --cwd /home/you/Projects/df-wt start a new fort
```

This is the right tool for starting unrelated work from a conversation you're already in — e.g. kicking off a Dwarf Fortress fort on a cheaper model from a Project Zomboid research conversation — without carrying any of that context forward. `--fresh` is handoff-only: combining it with `--author source` or `--author-model` is rejected (there is no document to author), and `--fresh --hold` needs focus text, since there would otherwise be nothing to hold.

## When to use

- A long-running conversation is near the context wall.
- The current agent knows dead ends, hazards, or file relationships that a passive summary may miss.
- You want a deliberate context transfer before switching models, harnesses, or tasks.

To launch a parallel lane, use `pan lane start`, not `pan handoff`.

The successor nests under the source conversation in the Command Deck and the Agents History, and shows `continues ← #<id>` — except a `--fresh` successor, which is a top-level conversation with no `continues ←` link.

Use a normal summary fork when a quick passive summary is enough. Use a plain fork only when staying within Claude Code-compatible raw history.

## Focus

The positional text after `<conv>` is the focus — a short statement of what the successor should concentrate on. Quotes are optional; everything after the conversation reference (excluding flags) is joined with spaces. Keep it short and task-oriented; the focus is injected into the handoff-authoring prompt, not used as the new conversation's user request.

**Hard ceiling: 10,000 characters** (PAN-3737; multi-line focus is allowed). Don't pack the backstory into the focus even so; the detail belongs in the transcript the author reads or in a brief file in the successor cwd. The focus only steers what the author emphasizes.

## Title

Without `--title`, the new conversation is titled `Handoff: <first ~70 chars of focus>` (or `Handoff: <source title>` when there is no focus). Pass `--title "<title>"` to name it explicitly — useful when the focus is a file pointer like "Read .pan/handoff-brief.md FIRST" and would otherwise become the title verbatim:

```bash
pan handoff self --title "Checkout webhook repair" Read .pan/handoff-brief.md FIRST and follow it exactly.
```

A blank `--title` falls back to the default naming above.

## Authoring modes

`--author external` (default) spawns a separate authoring session that reads the source JSONL transcript and writes the handoff document. The source conversation is never contacted — its context stays clean, and the source can be ended. The authoring model is `--author-model` when given, else `conversations.handoff_author_model`, else the source conversation's own model; `pan handoff` prints which one it used. The source model is checked first: if Claude Code cannot run it, its provider is off, or its sign-in or key is missing, the handoff is refused before anything is created, and the message says how to continue. `--author-harness` is ignored: the author harness is provider-default-only (PAN-1984). Cheaper models work well for routine handoffs; reach for a larger model when the conversation has nuance the document needs to preserve.

`--author source` asks the live source agent to write the handoff document in-conversation. This adds the prompt and the doc to the source's transcript (polluting its context) and uses whatever model the source is currently running. It can still be the right choice when the source agent has live state — open files, recent commands, in-flight reasoning — that a transcript reader would miss.

## Fallback behavior

`pan handoff <conv>` always attempts to create a usable new conversation. If the live-agent handoff cannot complete, Overdeck falls back to a summary fork and prints the fallback reason. An oversized source conversation is never a hard failure: it is auto-degraded through a truncated smart summary, then a heuristic fallback, then a focus-only seed, and the handoff still spawns.

Common fallback reasons:

- `source-ended` — the source conversation is already ended.
- `handoff-timeout` — the source did not write both the document and `.done` sentinel in time.
- `handoff-validation` — the document did not satisfy the handoff contract.
- `source-workspace-devcontainer` — the source cannot write to the host handoff directory from a workspace container.
- `handoff-request-failed` — the authoring request failed (e.g., context overflow) and the system fell back to a degraded summary.

## Output

`pan handoff` prints the new conversation's id and link as soon as the server creates it, then waits for the session. Waiting can take minutes, so run the command once and keep that id.

While a handoff is in progress, a repeat with the same source conversation, working directory and focus is refused (`handoff-in-progress`). No new conversation is created, and the message names the running one: wait for it. A different focus or directory is accepted.

To see whether a handoff is still running, look at the printed conversation. Do not use `pgrep -f "pan handoff"`: it cannot match, because the process is `node …/dist/cli/index.js handoff`.

Successful handoffs print the new conversation id, tmux session, model, harness, dashboard link, and handoff doc path. An external handoff also prints `Author model: <model> (<why>)`, where `<why>` is `--author-model`, `conversations.handoff_author_model` or the source conversation's model. Fallbacks print the same new conversation details plus a yellow fallback notice.

If the new session cannot start and nothing ran or was written for it, Overdeck removes the new conversation: `pan handoff` prints `Handoff failed: <reason>` and `No conversation was kept.`, names a handoff document that was already written, and exits 1. A conversation that is kept after a failed handoff also names the handoff document in its error. A successor that ends at its start is reported as `The new session in <folder> ended at its start.`

## See also

- `pan conv current` (alias `pan conv whoami`) — print the conversation you are running inside; the deterministic answer to "which conversation am I?".
- `pan fork [conv]` — create a summary or plain fork without asking the source agent to author a handoff; also self-detects when `<conv>` is omitted.
- `/pan-workflow` — broader Overdeck workflow guidance.
