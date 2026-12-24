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

The poller (`startBackgroundTaskPolling`) runs every 2 seconds. A task's wire `status` comes
from one pure function, `backgroundTaskWireStatus(task, outputMtimeMs, nowMs)`
(`background-tasks.ts`): its notification status as-is (`completed`, `failed`, `killed`),
`unknown` when the notification carried an unrecognized status, or, for a task with no
notification yet, `running` unless it has been quiet for **30 minutes** (no output-file change
and no new launch record), when it reads `unknown` too. Once a task reaches a final status its
output file is read once more and never reopened. The list counter (PAN-7020, "List count"
below) calls the same function, so the panel and the conversation list never disagree about
whether a task still counts as running.

## Event and upsert semantics

The conversation stream (`pan.subscribeConversationMessages`) emits
`{ kind: 'backgroundTasks', tasks }` — no new HTTP route, no frontend polling. Each task's wire
fields include `toolUseId`, `taskId`, `status`, `tail`, `outputBytes`, `truncated`, the optional
`exitCode` and `unavailable`, and (PAN-7020) the optional `launchedAt`: the launch record's
timestamp as an ISO 8601 string, used by the waiting strip's duration display. Tasks are an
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

## Waiting strip

`BackgroundTaskWaitingStrip` (`messagesTimeline/BackgroundTaskWaitingStrip.tsx`) renders below
the timeline and above the composer, naming the background Bash tasks a turn left running after
it ended. It is gated on `conversation.sessionAlive` being true, the turn having ended
(`!turnActive`), and at least one tracked task reading wire status `running` — `unknown`,
`completed`, `failed` and `killed` never show, and a task leaves the strip the moment its status
changes.

Each row joins a task to its Bash work-log entry by `toolUseId`. The description is
`entry.detail`, else the first line of `entry.command`, else `Background command` when no entry
is loaded; an unjoined row is not a button and reveals nothing. At most **3** rows show, newest
launch first; a fourth line reads `+N more`. One `setInterval(…, 1000)` ticks the displayed time
while the strip renders at least one row, clearing itself when it renders nothing or unmounts.

### Time text

`backgroundTaskTiming` (`messagesTimeline/backgroundTaskTiming.ts`) is the one source of a running
task's time text; any surface that shows one calls it. Its durations come from
`formatRunningDuration` in the same module: seconds under a minute (`"12s"`), minutes and seconds
under an hour (`"4m 12s"`), otherwise hours and zero-padded minutes (`"1h 05m"`); a non-finite or
negative value reads as `0s`.

A **plain sleep** counts down (`6m 25s left`). After comments are removed, such a command is only
`sleep` and one or more decimal durations on one line, each with an optional `s`, `m`, `h` or `d`;
the durations add up. Compound commands, variables, loops and wrappers are not plain sleeps. The
command is read from `entry.command ?? entry.toolInput.command` (the Claude parser fills only
`toolInput`), and an entry with `bodyOmitted` is never a timer, because the server cut its text.

The end is one of two start times plus the duration:

- **Launched in the background** (`run_in_background: true`): `task.launchedAt`. Permission checks
  and hooks run between the request and the launch, so `entry.createdAt` would end the timer early.
- **Otherwise**, and when `launchedAt` is missing: `entry.createdAt`. A foreground command moved to
  the background later started when it was asked for, not when it moved.

Remaining time rounds up to a whole second. When none is left and the task still reads `running`,
the row reads `finishing`. A timer row's tooltip, on the whole row, is
`<description> · Ends at HH:MM` in local 24-hour time. Every other row reads `running 2m 35s`,
counted from `entry.createdAt` (else `launchedAt`), or `running` when neither is known.

A silent task reads `unknown` after 30 minutes (`BACKGROUND_TASK_IDLE_MS`), so a `sleep` longer
than that counts down for 30 minutes and then leaves the strip.

Clicking a row with a loaded entry calls `onReveal(toolUseId)` — the Reveal mechanism: a React
context `WorkEntryRevealContext` (`messagesTimeline/backgroundTaskOutput.tsx`), owned per
conversation panel by `useWorkEntryRevealState()` and provided around both the timeline and the
strip. `MessagesTimeline` finds the work-log row carrying the id, scrolls it into view and
flashes it, expanding a collapsed `WorkLogGroup` and opening the entry's body
(`SimpleWorkEntryRow`) along the way; a request naming an id no row carries is consumed at once
so it cannot resolve later. There is no paging of older history to find a reveal target outside
the loaded window.

## List count

`countRunningBackgroundTasks` (`src/dashboard/server/services/conversation/background-task-count.ts`)
answers how many background tasks a transcript has running, for the conversation list row —
without opening or reading any output file. It keeps a bounded LRU of at most **64** transcripts,
each an incremental `createBackgroundTaskScanner`; calls on one transcript are serialized through
a promise chain, since the scanner's read offset is not safe to share across concurrent calls.
For each `running` task it takes one `lstat` of the task's already-validated output path for its
mtime (a missing or failed `lstat` counts as `-1`, so only `launchedAt` applies), then calls
`backgroundTaskWireStatus` with that mtime to decide whether the task still counts.

The conversation list (`src/lib/overdeck/conversation-list.ts`) carries the result as
`runningBackgroundTaskCount: number` on each enriched row. It is computed only for a live row
(`sessionAlive`) whose harness capability `supportsBackgroundTasks` is true (Claude Code only)
and whose transcript exists; a counter rejection reads as `0`. A row that ended since the
enrichment snapshot (`withCurrentRows`) is forced to `0`; unenriched rows, vault browse copies
and linked rows omit the field entirely, and the frontend reads an absent value as `0`.

`resolveConversationStatus` (`CommandDeck/conversationStatus.ts`) turns a positive count into the
`background` status variant — `kind: 'live'`, label `Waiting on N background task(s)`,
`activityWord: 'Waiting'` — directly below the `isWorking` priority and above `offline`/`idle`,
so a live row with no other higher-priority status still says what it is waiting on instead of
reading as idle. The glyph is lucide `Hourglass` (`ConversationStatusSlot.tsx`), styled like the
existing working-pulse icons; both flat and nested rows get it through the shared status slot.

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
