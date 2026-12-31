# PAN-8345 live proof: Stop, plan answers and questions in Herdr

Run on 2026-12-31 (times in UTC), on build `4d440c39cf1` of `feature/pan-8345` (`/api/health` said
`buildDirty: false`, `mode: peer`). Herdr 0.9.1, Pi 1.12.0, Claude Code on `claude-haiku-5-5`, and
`gemma4:12b` on local Ollama for Pi and Oh My Pi.

## Setup

```bash
# A second home, its own Herdr session, a peer dashboard. All HERDR_* variables unset (env -i).
env -i ... OVERDECK_HOME=<home> herdr --session overdeck-af14673f server
env -i ... OVERDECK_HOME=<home> OVERDECK_TERMINAL_BACKEND=herdr OVERDECK_DISABLE_DEACON=1 \
  API_PORT=4345 HOST=127.0.0.1 OVERDECK_DASHBOARD_URL=http://127.0.0.1:4345 node <link to dist/dashboard/server.js>
```

Every call below went to `http://127.0.0.1:4345` with the internal token of that home.
`<instance>` is `overdeck-af14673f`.

## Deviations from the plan

1. **The gateway is `uatlocal`, not `ollama`.** `ollama` is a reserved gateway name, so
   `custom:ollama/gemma4:12b` is refused.
2. **The context window is declared as 131072.** With 32768, Pi's prompt of about 43k left one token
   for the answer. Ollama itself served 32768.
3. **Some messages were typed with `herdr agent prompt`, not sent by the message route**: Pi's second
   message and Oh My Pi's second question. (Oh My Pi's first prompt timed out once and arrived on the
   start's own retry.) The Pi extension builds its paths from `homedir()` and
   ignores `OVERDECK_HOME` (`overdeckPathsFor` in `packages/pi-extension/src/index.ts`), so in a second
   home its control channel watches `~/.overdeck` and the message route times out. This is older than
   this branch and does not touch Stop, the plan answer or the question answer, which all went through
   their routes. The same cause wrote agent folders and heartbeats of the three test conversations into
   the live home; they were removed afterwards, as was the `custom-uatlocal` entry in the Pi and Oh My Pi
   model registries.

## Pi: Stop in a running turn (conversation `conv-20261231-9249`)

`herdr --session <instance> agent list`, before Stop:

```json
[
  {
    "title": "conv-20261231-9249",
    "agent": "pi",
    "agent_status": "working",
    "pane_id": "w1:p3"
  }
]
```

19:01:28, the pane before Stop (`agent_status: working`):

```text
   *   *Part I: The Routine:* A typical day. The polishing of the brass, the walking of the stairs, the observation of
 the sea.
   *   *Part II: The History:* Flashbacks to when he took over. The transition from steam to electricity. The ghosts of
 those lost at sea.
   *   *Part III: The Warning:* A barometer drop. The change in the wind. The arrival of the storm.
   *   *
 ```

── ⠼ Working ───────────────────────────────────────────────────────────────────────────────────────────────────────────

~/.cache/pan8345/work (master)
23.9%/131k (auto)                                                                           (custom-uatlocal) gemma4:12b
```

19:01:28, `POST /api/conversations/20261231-9249/abort`:

```text
{"ok":true,"key":"Escape"} [HTTP 200]
```

The pane 3 s later (`agent_status: done`):

```text
   *   *Part III: The Warning:* A barometer drop. The change in the wind. The arrival of the storm.
   *   *Part IV: The Storm:* The night the "Lady Margaret" (a ghost
 ```

 Operation aborted

~/.cache/pan8345/work (master)
24.2%/131k (auto)                                                                           (custom-uatlocal) gemma4:12b
```

19:01:35, a second message in the same conversation; answered at 19:01:43:

```text
 Reply with exactly one word: PINEAPPLE

 PINEAPPLE

~/.cache/pan8345/work (master)
↑5 ↓8 R16k CH100.0% 12.5%/131k (auto)                                                       (custom-uatlocal) gemma4:12b
```

## Pi: Stop after the agent ended

19:01:51, the `pi` process in the pane was ended (`kill <pid>`). `agent list` then:

```json
{"agents": [], "type": "agent_list"}
```

```text
Conversation session ended. Close this panel or click Resume to start a new session.
~/.cache/pan8345/work$
```

19:01:56, `POST /api/conversations/20261231-9249/abort`:

```text
{"error":"Stop reached nobody: no running agent was found in the terminal of this conversation.","code":"no-terminal"} [HTTP 409]
```

## Oh My Pi: a question (conversation `conv-20261231-2703`)

```json
[
  {
    "title": "conv-20261231-2703",
    "agent": "omp",
    "agent_status": "blocked",
    "pane_id": "w1:p6"
  }
]
```

### Answered with an option

The pane before. The rows carry no number:

```text
╭─ Ask ────────────────────────────────────────────────────────────────────────────────────────────────────────────────╮
│ Which color should the door be?                                                                                      │
├──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────┤
│ ❯ ○ Red                                                                                                              │
│   ○ Green                                                                                                            │
│   ○ Blue                                                                                                             │
│   ○ Other (type your own)                                                                                            │
│                                                                                                                      │
│                                                                                                                      │
├──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────┤
│ Enter select · n note · ↑/↓ move · Esc cancel                                                                        │
╰──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────╯
```

19:05:05, `POST /api/conversations/20261231-2703/pi-ask-answer` with `"answers": ["Green"]`:

```text
{"ok":true,"answeredLabel":"Green"} [HTTP 200]
```

The pane 2 s later:

```text
╭─── ? Ask ────────────────────────────────────────────────────────────────────────────────────────────────────────────╮
│  Which color should the door be?                                                                                     │
│  ○ Red                                                                                                               │
│  ◉ Green                                                                                                             │
│  ○ Blue                                                                                                              │
╰──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────╯
```

### Answered with free text

```text
╭─ Ask ────────────────────────────────────────────────────────────────────────────────────────────────────────────────╮
│ What should the house be called?                                                                                     │
├──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────┤
│ ❯ ○ Alpha                                                                                                            │
│   ○ Beta                                                                                                             │
│   ○ Other (type your own)                                                                                            │
│                                                                                                                      │
│                                                                                                                      │
│                                                                                                                      │
├──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────┤
│ Enter select · n note · ↑/↓ move · Esc cancel                                                                        │
╰──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────╯
```

19:05:54, the same route with `"answers": ["Lighthouse Cottage, with a blue door"]`:

```text
{"ok":true,"answeredLabel":"Lighthouse Cottage, with a blue door"} [HTTP 200]
```

```text
╭─── ? Ask ────────────────────────────────────────────────────────────────────────────────────────────────────────────╮
│  What should the house be called?                                                                                    │
│  ○ Alpha                                                                                                             │
│  ○ Beta                                                                                                              │
│  ✔ Lighthouse Cottage, with a blue door                                                                              │
╰──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────╯

 The house has been named "Lighthouse Cottage, with a blue door".
```

## Claude Code: a plan (conversation `conv-20261231-2801`, `bypassPermissions`)

### Approved (`approve-manual`)

The pane before:

```text
   Would you like to proceed?

   ❯ 1. Yes, and switch to BYPASS PERMISSIONS (no further prompts) for this session
     2. Yes, manually approve edits
     3. Tell Claude what to change
        shift+tab to approve with this feedback
```

19:09:17, `POST /api/conversations/20261231-2801/plan-action` with `{"action":"approve-manual"}`:

```text
{"ok":true} [HTTP 200]
```

The pane 3 s later. The status line said `manual mode on`, so the second row was chosen:

```text
● Approved Claude's plan
  ⎿  Plan saved to: ~/.claude/plans/crystalline-orbiting-brooks-of-bb950316-8d59-4035-804b-de3878c8ae1c.md · /plan to
     edit
     Plan: list files in this folder

     1. Run ls -la in /home/eltmon/.cache/pan8345/work and report the file names back.
     2. No files are read or changed; this is a test of the plan approval menu.

  Listed 1 directory

● The plan approval test went through. I entered plan mode, wrote a two-line plan, and exited with ExitPlanMode. You
  approved it, so I ran the listing.

  /home/eltmon/.cache/pan8345/work contains only a .git directory. There are no other files or folders in it.
```

### Rejected with feedback (`reject-feedback`)

The pane before:

```text
   Would you like to proceed?

   ❯ 1. Yes, and switch to BYPASS PERMISSIONS (no further prompts) for this session
     2. Yes, manually approve edits
     3. Tell Claude what to change
        shift+tab to approve with this feedback
```

19:09:34, the same route with
`{"action":"reject-feedback","feedback":"Do not print the date. Reply only with the word MARIGOLD and do not propose a new plan."}`:

```text
{"ok":true} [HTTP 200]
```

```text
  ⎿  Rejected Claude's plan:
     ╭──────────────────────────────────────────────────────────────────────────────╮
     │ Plan: print the current date                                                 │
     │                                                                              │
     │ 1. Run date in the shell and report the output to the user.                  │
     │ 2. No files are read or changed; this is a repeat of the plan approval test. │
     ╰──────────────────────────────────────────────────────────────────────────────╯

● MARIGOLD
```

The session transcript holds the feedback word for word:
`Do not print the date. Reply only with the word MARIGOLD and do not propose a new plan.`

## Places that stay as they are

| Place | Reached in Herdr? | Why it is right as it is |
|---|---|---|
| Codex approval, `deliverCodexApprovalChoice` | yes | It already reads and presses through the pane IO (PAN-5685). |
| Enter nudge after a fork, `injectForkSummary` | no | It returns before the nudge when delivery took the path `herdr`, or when the host has no tmux. |
| Two Escapes before a restart, `graceful-restart.ts` | no | `recovery.ts` passes `deliverAgentMessage` there, so no raw tmux key is used. |

## Not covered live

The dialog for development channels (`claudeCodeChannels`) was not part of this run. Its unit tests
cover a Herdr pane that appears at the third poll, and tmux.

## Cleanup

The three conversations were stopped, the peer dashboard ended, the Herdr session
`overdeck-af14673f` deleted, its tmux server ended and the second home removed.
