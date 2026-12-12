# Conversation background task output

Claude Code moves a `Bash` tool call to the background in three cases, all with the same
transcript fields: a call launched with `run_in_background: true` from the start, a call that
hit its 120-second timeout, and a call the user moved by hand. Overdeck reads that command's
output file and streams a cleaned tail of it to the conversation panel, so the Bash card shows
what a long-running command (a quality gate, for example) is doing instead of nothing for
minutes.

## Record shapes

**Launch record** — the transcript `user` record whose `message.content` holds the `tool_result`
block for the Bash call and whose top-level `toolUseResult` object has string fields
`backgroundTaskId` and `backgroundOutputPath`:

```json
{"type":"user","timestamp":"2026-12-08T00:06:08.576Z",
 "message":{"role":"user","content":[{"tool_use_id":"toolu_...","type":"tool_result","content":"...","is_error":false}]},
 "toolUseResult":{"stdout":"","stderr":"","interrupted":false,"isImage":false,"noOutputExpected":false,
   "backgroundTaskId":"bew3zbuio",
   "backgroundOutputPath":"/home/.../tasks/bew3zbuio.output",
   "timedOutAfterMs":120000}}
```

A launch record carrying a top-level `forkedFrom` field is history copied into a fork by Claude
Code; its command already ran (and finished) in the parent session, so it is never tracked.

**Task notification** — the record Claude Code writes when the background command ends, written
twice (a `queue-operation` `enqueue` record and a `user` record with
`origin.kind: "task-notification"`), both carrying the same `<task-notification>` text:

```text
<task-notification>
<task-id>bew3zbuio</task-id>
<tool-use-id>toolu_...</tool-use-id>
<output-file>/home/.../tasks/bew3zbuio.output</output-file>
<status>completed</status>
<summary>Background command "npm run typecheck" completed (exit code 0)</summary>
</task-notification>
```

`<status>` is one of `completed`, `failed`, or `killed`; any other value reads as `unknown`.
`<summary>` carries the exit code as `exit code N` when the command had one. Background
**subagents** use the same `<task-notification>` wrapper without the `<status>`/`<summary>` text
above; those are handled by `subagents.ts`, not this feature.

## The path rule and allowed roots

The server never opens the path a transcript names. `resolveTaskOutputPath` builds the expected
path from parts it already trusts — an allowed tmp root, the process uid, the transcript's own
directory and file name, and a validated task id — and only compares the transcript's
`backgroundOutputPath` against it (`src/dashboard/server/services/conversation/task-output-path.ts`).
A mismatch, including a relative path, a `..` escape, a wrong task id, session, or project, or a
non-`<taskId>.output` name, returns `null` and the task carries `unavailable: 'outside-session'`.

Allowed roots, resolved and deduplicated: `getAgentTmpDir()` (`<OVERDECK_HOME>/tmp`),
`os.tmpdir()`, and `/tmp`. The expected path is
`<root>/claude-<uid>/<encodedProject>/<sessionUuid>/tasks/<taskId>.output`.

`openTaskOutput` then requires every directory below the root to be real (no symlinks — a
`tasks` directory symlinked to another session's directory is refused before any read), opens
the file with `O_NOFOLLOW | O_NONBLOCK` (so a FIFO at that path returns at once instead of
blocking), and requires it to be a regular file. `ENOENT` reads as `missing`; a symlink, a FIFO,
a socket, or a device reads as `outside-session`.

## Tail cleaning and limits

`readTaskOutputTail` reads at most the last 16 KiB of the file, strips ANSI colour and cursor
sequences, collapses `\r` progress-bar overwrites to their final state, and keeps at most the
last **40 lines** and **4 096 bytes**, cutting on a line or UTF-8 character boundary so the tail
never splits a multi-byte character or starts mid-line when a boundary is available
(`src/dashboard/server/services/conversation/task-output-tail.ts`).

## Scan window, tracked tasks, and status

The scanner (`createBackgroundTaskScanner`) starts at `max(0, transcriptSize - 8 MiB)` and skips
to the next newline, so a task launched earlier than that window is never tracked. It keeps at
most the newest **20** tracked tasks, evicting the oldest. A transcript rewritten shorter than
the already-scanned offset resets the scanner from scratch.

The poller (`startBackgroundTaskPolling`) runs every 2 seconds. A task's wire `status` is its
notification status as-is (`completed`, `failed`, `killed`), `unknown` when the notification
carried an unrecognized status, or, for a task with no notification yet, `running` unless it has
been quiet for **30 minutes** (no output-file change and no new launch record), when it reads
`unknown` too. Once a task reaches a final status its output file is read once more and never
reopened.

## Event and upsert semantics

The conversation stream (`pan.subscribeConversationMessages`) emits
`{ kind: 'backgroundTasks', tasks }` — no new HTTP route, no frontend polling. Tasks are an
upsert list keyed by `toolUseId`: the first emission after subscribe carries every tracked task;
later emissions carry only tasks whose wire value changed. A transcript reset (a fork switch)
clears the server's last-emitted state, so the next emission re-sends every currently tracked
task. The frontend cache (`useConversationMessagesStream.ts`) mirrors this: it keeps at most the
newest 50 tasks, and clears them on a `messages` event with `reset: true` or a windowed snapshot
naming a different transcript — a fork's history copies the parent's Bash `toolUseId`s, so
keeping the parent's tasks would show the parent's output on the fork's cards.

Streams for one transcript share one poller and one output-tail cache (PAN-6440), keyed by the
transcript path: the transcript is scanned and each task's output built once per tick for all of
them. Each stream keeps its own last-emitted state, so the rules above hold per stream. The first
stream's options create the poller; a later stream's options are ignored. A stream that joins
receives every tracked task on the next run, and `forceReplay()` resends to its own stream only.

## Frontend join

A task's `toolUseId` equals the Bash work-log entry's `id` — the same join subagents use.
`BackgroundTasksContext` (`messagesTimeline/backgroundTaskOutput.tsx`) carries the conversation's
tracked tasks; `SimpleWorkEntryRow` (`messagesTimeline/workLogRows.tsx`) looks up the task for a
terminal-tool entry's id and renders the collapsed live tail, the header status text, and, when
expanded, the full tail.

## NonGoals

- The parser (`parser.ts`) and `WorkLogEntry` are unchanged; a separate scanner carries this
  state.
- No output in subagent transcript views, and no output for background commands run inside a
  subagent.
- No output for other harnesses (Codex, pi, OpenCode, ACP) or remote (Fly) agents whose files
  are not on this machine.
- No output in Shared Sessions viewers or in one-shot HTTP reads of ended conversations or dead
  agent sessions.
- No new HTTP route, no frontend polling, and no full-output viewer beyond the 40-line tail.
