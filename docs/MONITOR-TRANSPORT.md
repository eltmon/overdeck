# Monitor Transport (PAN-3015)

Manual, opt-in transport. `messageAgent` does not use it (PAN-3846), nothing
starts `pan monitor`, and no delivery needs it: a resume delivers the messages
that were saved for a stopped agent (PAN-8371, see [Saved messages](#saved-messages)).
The command stays. Operators may run `pan inbox <id> --unsent` to read what an
agent has not received yet.

The pattern is borrowed from Traycer's open-source `traycer monitor`
(github.com/traycerai/traycer, `clients/traycer-cli/src/commands/monitor.ts`),
adapted to Overdeck's existing durable mail queue.

## Why

Every keystroke-injection failure class disappears when no keystrokes exist:

- echo-confirmation + purge/backspace retries and the duplicate-writer race (PAN-1769)
- `send-keys` into a dead pane returning false success (PAN-2228 / PAN-2179)
- strict-supervisor echo failures stranding review feedback (PAN-1988)
- Enter-timing / settle-wait lag, paste placeholder matching, large-paste garbling (PAN-1803)

It was also meant to be the consumer of the mail queue (PAN-2668's complaint was
feedback stranded "in a queue nothing drains"). Since PAN-8371 the resume is that
consumer.

## Pieces

| Piece | Where | Job |
| --- | --- | --- |
| `pan monitor [id]` | `src/cli/commands/monitor.ts` | Long-running background task in the agent session. Drains saved mail of a running agent to stdout blocks, maintains presence. stdout = messages only; diagnostics = stderr. |
| `pan inbox [id] [--limit n] [--unsent]` | `src/cli/commands/inbox.ts` | Unary full-body re-read (monitor blocks truncate at 4000 chars). `--unsent` leaves out what reached the agent. Moves nothing. |
| Shared library | `src/lib/agents/monitor-transport.ts` | Presence protocol, mail-file format and names, drain/claim logic, block rendering. |
| Saved messages | `src/lib/agents/saved-mail.ts` | Claims the saved messages for a resume and settles them when the agent answered. |

## Presence protocol

The monitor writes `~/.overdeck/agents/<id>/monitor.json`
(`{pid, startedAt, heartbeatAt}`), refreshing the heartbeat every 15s and
removing the file on SIGINT/SIGTERM. A sender treats the monitor as live only
when the heartbeat is under 45s old (3 missed beats) AND the pid is alive.
A dead monitor never strands a message: the mail file is durable either way,
and the next resume delivers it.

## Mail flow

1. `messageAgent` saves a message that did not reach the agent as
   `mail/<stem>.md`: the agent is paused, suspended or stopped, the resume or
   the account move failed, the typed input could not go to the main agent, or
   no transcript could confirm it. Each file carries a provenance header:
   `# Message` / `source: <caller>` / `date: <iso>` / body. Files from before
   PAN-8371 can lack it; they still parse.
2. The next resume delivers it, see [Saved messages](#saved-messages).
3. A monitor that somebody started inside a **running** agent claims each new
   `mail/<stem>.md` first, by renaming it into `mail/read/` (claim-by-rename
   makes concurrent drainers safe), and prints it. From an agent in any other
   state it takes nothing.

   ```
   [overdeck:agent-message] source: pan-tell at: 2026-07-24T…
   <body, truncated at 4000 chars with a pan-inbox pointer>
   [overdeck:agent-message] end
   ```

4. `pan inbox` re-reads full bodies from `mail/`, `mail/sending/` and
   `mail/read/`.

`.pending.md` files remain codex notify-hook territory and `mail-*.json`
remains the FPP mailbox; the monitor never touches either. `messageAgent` no
longer writes `.pending.md` for a Codex app-server target: it delivers through
the app-server even mid-turn, and Codex adds the message to the running turn. `.delivered.md`
files are backups of messages that another transport sent (PAN-3738). The monitor
leaves them and `.held.md` files where they are.

## Saved messages

`resumeAgent` puts the saved messages of an agent into its first prompt, after the
continue text, oldest first, each with the time it was written (PAN-8371). The
code is `src/lib/agents/saved-mail.ts`. The place of a file is its state, and no
file is deleted:

| File | Meaning |
| --- | --- |
| `mail/<stem>.md` | The message did not reach the agent. The next resume takes it. |
| `mail/sending/<batch id>/<stem>.md` | It is in the prompt of a resume, and no answer is seen yet. |
| `mail/<stem>.held.md` | A resume left it out and told the agent once that it is waiting. |
| `mail/read/<stem>.delivered.md` | The agent answered the prompt that contained it. |
| `mail/<stem>.delivered.md` | A receipt of a message that was sent live. Only the name in `read/` proves a delivery: some transports accept a message without a proof. |

`<stem>` is the time of writing, or `dedup-<hash of the key>` for a message with
an idempotency key.

**Proof of the turn.** An accepted send is no proof. The prompt ends with the
batch id (`End of saved messages (saved-mail-…)`), and a batch counts as
delivered when a session file of the agent contains that id and, after it, a
record that the model wrote (`transcriptAnsweredMarker` in
`transcript-turn.ts`). The resume waits up to 30 seconds for it. Without a proof
the files stay in `sending/`. The next resume looks again: with a proof the files
move to `read/`, without one they go in again. So a crash after the answer repeats
nothing, and a crash before it loses nothing.

**Limits.** A resume takes messages of the last 7 days, at most the 10 newest,
4,000 characters of each. Older ones, further ones, and files without a `source:`
and `date:` header (from before PAN-8371; many of them were delivered) are held.
One line in the prompt gives their number and the command that prints them:
`pan inbox <agent> --unsent --limit <n>`.

**Review signals.** A saved `REVIEWER_READY …` or `REVIEWER_FAILED …` belongs to
the review round before. It is held without a line, because the parent would count
a lane as finished. The reports are on disk.

**No second copy.** `messageAgent` asks the saved mail before it sends a keyed
message, also directly after a resume or an account move. A key in `read/` is
answered as `deduplicated`. A key in `sending/` is answered as not delivered
while the agent lives, so the caller tries again. When a message reaches the agent live,
its saved copies (the same key or the same text) move to `read/`. A text without a
key is never refused as a repeat: a person may send "continue" twice.

**Not covered.** `restartAgent`, `pan recover` without `--compact` and a fresh
start begin with their own prompt; the files wait for the next resume. Nothing
resumes a conversation with its mail, so `pan tell` promises no delivery there.

## Boundaries

- **Mid-session only.** Kickoff and resume delivery, with the saved messages, use
  the injection paths (`deliverAgentMessage` / `deliverInitialPromptWithRetry`) —
  no monitor exists before the session's first turn.
- **Claude Code only.** Codex (app-server), ACP, and Pi (RPC FIFO) already
  have structured transports and are untouched.
- **Fallback preserved.** Every keystroke transport remains in place for
  sessions without a running monitor (specialists, conversations, pre-monitor
  turns, crashed monitors).
