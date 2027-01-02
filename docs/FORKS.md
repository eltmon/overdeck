# Conversation Forks

Overdeck lets you fork any conversation to create a new session that continues the work. Forking is useful when:

- A conversation is running out of context window
- You want to switch models mid-task
- You want to experiment with a different approach while keeping the original
- You want to split a multi-topic conversation into focused threads

## Fork Modes

### Summary Fork (Default)

A **summary fork** distills the conversation history into a structured summary and injects it as the first message in the new session.

**What happens:**
1. Overdeck reads the entire JSONL history (from the last compact boundary, if any)
2. A summary model (configurable, default: Sonnet 4.6) generates a structured checkpoint covering goals, progress, decisions, and next steps
3. The new conversation spawns with the summary as its initial context
4. The model acknowledges the summary and waits for your next instruction

**Advantages:**
- Works across any model or provider switch (Kimi → Opus, Anthropic → OpenAI, etc.)
- Drops irrelevant noise and tool call churn
- Typically much smaller token footprint than raw history
- No risk of provider-specific block validation errors

**Disadvantages:**
- Costs extra tokens for summary generation
- Loses verbatim message history (the model can't reference exact prior turns)
- Very large conversations may require chunked incremental summarization (handled automatically)

### Plain Fork

A **plain fork** copies the raw JSONL history (from the last compact boundary) into a new session file and resumes it with `--resume`.

**What happens:**
1. Overdeck copies JSONL entries from the last `compact_boundary` forward
2. Thinking blocks are sanitized: `thinking` blocks with signatures are converted to plain `text` blocks to prevent cross-model API errors
3. The new conversation spawns with `claude --resume <sessionId>`
4. Claude Code loads the full raw transcript directly

**Advantages:**
- Preserves exact message history, tool calls, and reasoning chain
- No summary generation cost
- The model sees its own prior turns authentically

**Disadvantages:**
- Carries the full token weight of the history
- Cross-model forks may still fail if the history contains provider-specific tool schemas or other non-portable blocks
- Less practical for very long conversations

### Handoff (agent-authored)

A **handoff fork** asks the live source agent to write the seed text itself, then starts the new conversation from that authored handoff document. The fork window reads the harnesses whose source agent can do this from `GET /api/settings/handoff-authors`, which lists the transcript adapters with `supportsSourceAuthoredHandoff` (`src/lib/conversations/transcript-adapter.ts`).

**What happens:**
1. Overdeck creates a handoff document path under `${OVERDECK_HOME}/handoffs/` using the source conversation id and timestamp, for example `${OVERDECK_HOME}/handoffs/<source-conv-id>-<iso-ts>.md`.
2. Overdeck renders the inlined prompt template from `roles/handoff.md`, substituting the optional `--focus` text and the exact output path.
3. The prompt is delivered to the source conversation through `deliverAgentMessage()` so Channels and tmux fallback use the same message-delivery primitive as normal agent communication.
4. The source agent writes the Markdown handoff document and then creates the sibling sentinel file `<source-conv-id>-<iso-ts>.md.done` only after the document is complete.
5. Overdeck polls asynchronously for both the document and sentinel, validates the document, and injects the document text into the target conversation as the first message.

**Document contract:**
- The document must be at least 200 characters after trimming.
- It must include an H2 `## Suggested skills` section.
- It should reference artifacts by stable path, issue, commit, log, screenshot, or URL rather than copying large source material into the handoff.
- It must redact secrets and sensitive data such as API keys, passwords, tokens, cookies, private keys, and PII.

**Focus:**
- `pan handoff <conversation> --focus "..."` and the dashboard Focus field tell the source agent what the successor most needs to know.
- If no focus is provided, the prompt tells the agent to write a general continuation handoff.

**Title:**
- Without an explicit title, the new conversation is titled from the first ~70 characters of the focus (`Handoff: ...`), or `Handoff: <source title>` with no focus.
- Pass `--title "<title>"` (CLI) or use the dashboard Title field to name the successor explicitly (PAN-3768). A blank title falls back to the focus-derived default.

**Timeout and fallback:**
- The default handshake timeout is 5 minutes (`300_000ms`).
- Timeout, validation failure, source-ended state, or source-in-workspace-devcontainer detection automatically falls back to a summary fork.
- Fallback keeps the command useful: the target conversation still starts, but its title is `Summary Fork: ...` instead of `Handoff: ...`.

**Author model (PAN-7121):** `src/lib/conversations/handoff-author-model.ts` holds the one rule for which model writes an external handoff document. The server decides it in `handleConversationSummaryFork`, before the successor row exists.
- Order: the request's `handoffAuthorModel` (`--author-model`, or a model picked in the dashboard dialog), then `conversations.handoff_author_model`, then the source conversation's own model. There is no literal default. The CLI, the dialog and the MCP tool send a model only when a person picked one.
- Only the source-model fallback is checked. It is refused when Claude Code cannot run it (`opencode/*`, `grok/*`, Muse, `kimi-code/*`), when its provider is turned off in Settings → Providers, when its sign-in or API key is missing, or when the model is unknown. A requested or configured model is not checked: if it fails while authoring, the handoff falls back to a summary as before.
- A row with no model reads one from the source transcript (`extractModelFromSessionFile`); none found is a refusal. Retired ids go through `resolveModelId`.
- The check starts and probes nothing: it never calls `getProviderEnvForModel` or `applyFallback`.
- A refusal answers 400 with code `handoff-author-unavailable`, names the model, the reason, `--author-model` and the setting, and creates no row. A success answers `handoffAuthorModel: { model, from }` (`from` is `request`, `setting` or `source-conversation`), which `pan handoff` prints as `Author model:`. The resolved model is persisted in the fork request, so restart recovery never chooses again.
- `--fresh` and `handoffAuthor: "source"` resolve no author.

**Failed handoffs (PAN-7121):** when a later step of a handoff fails, `src/lib/overdeck/handoff-discard.ts` removes the row the request created if it has no live session, no non-empty transcript, no held kickoff, no scheduled message or schedule, and no conversation linked under it. It restores the source's earlier handoff link and deletes no file: the handoff document and the launch folder stay on disk. Any doubt, including a liveness check that fails, keeps the row marked failed.
- This applies only to `forkMode: 'handoff'` (fresh starts included) and only from the request that created the row. Summary forks, exact copies, Session Vault "Continue here" and restart recovery (`recoverStuckForks`, which also sees rows an older version created) keep today's failed row.
- The reason is kept in memory by `src/lib/overdeck/removed-handoffs.ts` (last 100). `GET /api/conversations/:key` then answers 410 with `{ error, code: 'handoff-failed' }`; after a dashboard restart it answers 404.
- Poll by name. A conversation's numeric id is its SQLite `rowid`, and the table has no AUTOINCREMENT, so the next conversation can reuse a removed id. `pan handoff` and the dashboard watcher (`src/dashboard/frontend/src/lib/handoffOutcome.ts`) both read the new conversation by name.

**Repeated handoffs (PAN-6087):** a handoff request that matches one still in progress answers 409 with code `handoff-in-progress`, names the running conversation and creates no row, so a retried `pan handoff` does not start a second session in one worktree. `src/lib/overdeck/handoff-in-progress.ts` holds the rule.
- The key is the source conversation, the working directory (compared as a real path, so a symlink or a trailing slash is the same directory) and the focus. Model, title, `--hold` and `--fresh` are not part of it, because a retry often changes them. It applies only to `forkMode: 'handoff'`, `--fresh` included.
- Focus is in the key because one source may fan out several different handoffs into one directory on purpose.
- "In progress" means `fork_status` is set and not `failed`. A stopped or archived row still counts: stopping or archiving a conversation does not cancel its fork pipeline, which still starts the session.
- No `await` may come between the deciding check and `setForkRequest`, or two requests sent at once both pass. The pane role is therefore written before the row is created, which also means restart recovery always finds it.

**Caveats:**
- Workspace devcontainer sources cannot write to the host `${OVERDECK_HOME}/handoffs/` in v1, so Overdeck falls back to summary fork when the source cwd is a workspace path and that workspace stack is up.
- Handoff seed text is portable Markdown, so Pi targets consume it the same way they consume summary forks. Plain forks remain Claude-Code-only because Pi cannot resume Claude JSONL history.

The pipeline lives in `src/lib/overdeck/conversation-forks.ts` and its seed helpers in `src/lib/conversations/summary-fork.ts`; the authoring prompt template lives in `roles/handoff.md`.

### Fresh start (PAN-4565)

`pan handoff <conversation> --fresh` (or the dashboard's "Fresh start" checkbox under Agent handoff) starts a **clean** conversation that borrows only the source's defaults — project, cwd, model, effort. It is a boolean on a handoff request (`forkMode: 'handoff'`, `fresh: true`), not a fourth fork mode.

**What a fresh start never does:**
- No handoff document is authored and no summary is generated.
- The source transcript is never read — a fresh start succeeds even when the source has no session file on disk, and even when `conversations.handoff_author_model` is unset.
- The successor gets no parent link: `parentConversationId`/`parentConversationName` are null, it is a root conversation, and it shows no source caption in the Command Deck or Agents History.
- By default the successor starts without the source's issue, as it starts without its context: `issueId` is explicit (`--issue`) or detected from the effective cwd's git branch.

**Focus = first message:**
- The `--focus` text (if any) is delivered verbatim as the successor's first message — it is never handed to an author or summarizer.
- No focus: the successor launches and waits for the operator's first message, same as starting a conversation with nothing queued.
- `--fresh --hold` with no focus is rejected (`fresh with hold needs focus text: there is nothing to hold`) — there would be nothing to hold. `--fresh --hold` with a focus holds the focus the same way `--hold` holds a normal kickoff.
- `--fresh` combined with `--author source` or `--author-model` is rejected — there is no document to author.

**Title:** without `--title`, the successor is titled from the focus directly (no `Handoff:` prefix), truncated the same way as a normal handoff title; `New conversation` with no focus.

**Lane refusal:** a fresh start is refused (400) when the source is a gauntlet lane or any conversation in a lane's successor chain — a fresh start's missing parent link would silently drop the lane standing (`run`/`key`/`role`) that a lane only carries through that link (PAN-4223 D21). Use a normal handoff, or `pan lane start --reuse`.

**Recovery:** a dashboard restart during a fresh start replays it as a fresh start — `recoverStuckForks()` forwards the persisted `ForkRequest.fresh` to `runForkPipeline()`, which still never authors or reads the source transcript.

### Fork from this response (PAN-5852)

`POST /api/conversations/:name/summary-fork` with `throughMessageId` (an assistant row id) and
`expectedLastRowId` forks the conversation through one finished response. The dashboard sends it
from the fork button on each turn's last assistant row; there is no dialog.

- `resolveForkCutAt` (`src/lib/overdeck/conversation-fork-through.ts`) reads the source rows with
  `readConversationRows`, refuses a changed source (409 `stale`, the client's `expectedLastRowId`
  against `lastServerRowId`), refuses a row that is not a finished turn's last assistant row (422
  `ineligible`), and refuses while the source is being rewound (409 `rewinding`). The cut is the
  first user row after the response, or none when the response ends the last turn.
- `forkThroughBody` ignores the client's `forkMode`, `fresh`, `hold`, `focus`, `cwd`, `model`,
  `harness` and `issueId`: the fork runs in the source's folder on the source's model and harness,
  keeps the parent link and the inherited issue, and is titled `Fork: <source title>`.
- Per source tier (the `conversationRewind` capability):
  - Claude Code: a plain fork whose copy stops before the cut (`copyClaudeSessionBefore`), or the
    whole transcript when there is no cut.
  - Pi: `copyPiSessionBefore` into the fork's own sessions folder; the fork resumes that copy.
  - ACP, OpenCode, Grok, Antigravity: a fresh session that receives the kept history as one
    seed message (`renderKeptHistorySeed`) through `deliverForkSeed`.
  - Codex: off (`none`). The code path exists (the source host's `turn-id` op and the fork host's
    `codex-fork-from.json` handshake with `thread/fork`), but a forked Codex thread's rollout shows
    no inherited rows, so the timeline would be wrong.
- `ForkRequest.throughMessageId` is persisted. `recoverStuckForks` re-locates the response in the
  source; when it is gone (for example after a compaction) the fork fails with "The forked
  message is no longer in the source conversation." It never falls back to copying everything.

## Fork Options

When forking from the dashboard, you can configure:

| Option | Default | Description |
|--------|---------|-------------|
| **Plain fork** | Off | Copy raw history instead of generating a summary |
| **Handoff fork** | Off | Ask the live source agent to author the seed document |
| **Focus** | Empty | Optional guidance for what the source agent should emphasize in a handoff |
| **Title** | Derived from focus | Explicit name for the new conversation; defaults to `Handoff: <first ~70 chars of focus>` |
| **Fast summary (no LLM)** | Off | Use a heuristic fallback instead of calling an LLM to summarize. Faster and free, but less nuanced |
| **Include thinking in summary** | Off | When generating a summary, include thinking block content as labeled text. Increases summary size but preserves reasoning details |
| **Summary model** | Configured compaction model | Which model generates the summary. Only applies when Fast summary is off |
| **Launch model** | Source conversation's model | Which model the new forked conversation uses |

### Thinking Block Behavior

Thinking blocks are handled differently depending on fork mode:

**Summary fork:**
- Thinking blocks are stripped from the serialized conversation sent to the summary model by default
- If **Include thinking in summary** is enabled, thinking content is included as `[thinking]: ...` text in the summary
- The new conversation never receives signed thinking blocks — only plain text

**Plain fork:**
- Thinking blocks are sanitized during copy: `type: "thinking"` blocks are converted to `type: "text"` blocks with a `[Thinking]` prefix
- This prevents `Invalid signature in thinking block` errors when resuming cross-model

## What Gets Preserved

| Property | Preserved? | Notes |
|----------|-----------|-------|
| Issue ID | Yes | New conversation is linked to the same issue |
| Working directory (`cwd`) | Yes | Defaults to source conversation's cwd. An explicit `cwd` that is a project's primary checkout is refused unless an operator passes `--allow-primary`. |
| Effort level | Configurable | Inherited from source; overridden by `effort` / `--effort`; clamped to the successor's model |
| Model | Configurable | Defaults to source model, overrideable at fork time |
| Message history | Mode-dependent | Summary fork: distilled; Plain fork: copied raw |

## Model Switching

Switching models when forking is common, but comes with caveats:

- **Summary fork + model switch:** Safe. The summary is plain text, portable to any model.
- **Plain fork + same model:** Safe. Raw history loads directly.
- **Plain fork + different model:** Risky. Even with thinking sanitization, tool schemas and other provider-specific metadata may cause issues. The dashboard shows a warning when you select a different launch model with plain fork enabled.

The phone app starts a handoff with another model from the sheet **Model** of a conversation (**Continue with another model**, PAN-8567), and a fresh start when nothing was written in the conversation yet.

## Token & Cost Implications

**Summary fork costs:**
- Summary generation: proportional to conversation length. Chunked for large conversations.
- The summary model's rate applies (default: Sonnet 4.6 at $15/1M input tokens)

**Plain fork costs:**
- No generation cost
- But the new conversation starts with the full history token count, so the first turn costs more

**Fast summary costs:**
- Zero LLM cost
- Parses JSONL locally and extracts user messages, files modified, and tools used

## Handoff Prompt Template

Agent-authored handoff forks use the orchestrator-injected template in `roles/handoff.md`. The template defines the Markdown handoff contract, including the required `## Suggested skills` section, artifact-reference rules, redaction requirements, and the `{{outputPath}}` plus `.done` sentinel completion protocol.

## Held kickoff (PAN-4499)

`pan handoff --hold` (and the fork modal's "Hold — start it myself" checkbox)
authors the kickoff, creates the row, and launches the session, but sends
nothing to the harness. The kickoff text is stored on
`conversations.held_kickoff` (non-null means held) via the leaf module
`src/lib/overdeck/conversation-kickoff-store.ts` (`holdKickoff`,
`readHeldKickoff`, `claimHeldKickoff`, `restoreHeldKickoff`). `runForkPipeline`
checks `ForkRequest.hold`: when set, it calls `ensureForkSessionReady` as
normal, then `holdKickoff()` instead of delivering, and the row finishes with
`forkStatus = null` — no new `forkStatus` value exists for "held", so the
lifecycle sweeper and the CLI's `isForkResultInProgress` treat it exactly like
a finished fork. A dashboard restart resumes a held fork the same way, from
the persisted `ForkRequest.hold`, and still never delivers.

The kickoff door, `src/lib/overdeck/conversation-kickoff.ts` and the route
`src/dashboard/server/routes/conversation-kickoff.ts`
(`GET`/`POST /api/conversations/:name/kickoff`), is the only path that sends a
held kickoff, and it sends it at most once:

- `GET` answers `{ held: true, text, focus? }` or `{ held: false }`. `focus` is
  the trimmed `handoffFocus` from `fork_request` (`heldKickoffFocus`), omitted
  when there is none (PAN-4596).
- `POST` (optional body `{ text }`) atomically claims the held kickoff
  (`claimHeldKickoff`, a single SQLite transaction — D's exactly-once guarantee
  needs no client-side locking). A second `POST`, or one on a conversation that
  was never held, answers 409 and sends nothing. The claimed text (or the
  operator's edited `text`) is delivered through `deliverForkSeed`, the same
  tail `runForkPipeline` uses for a fresh fork's delivery. If `ensureForkSessionReady`
  or delivery throws, the door restores the hold with `restoreHeldKickoff` and
  marks `forkStatus = 'failed'`; a `'stranded'` delivery (the text reached the
  terminal pane but was never submitted) does not restore, since the text is
  already there. The door never calls `markConversationEnded` — the session is
  a live conversation, not a failed fork.
- `pan handoff start <conv>` (`src/cli/commands/handoff-start.ts`) is the CLI
  front-end: it POSTs the door and polls with the same
  `waitForForkPipeline` helper `pan handoff` itself uses.

**Ended held conversations (PAN-4596).** A held conversation whose session
ended before anyone started it has no transcript, because Claude Code writes
the JSONL only on the first message. Its panel used to show the generic "no
saved history" state with Resume Session. Now `ConversationView`
(`ConversationPanel.tsx`) reads the door for every ended conversation
(`useHeldKickoff(name, { enabled: !sessionAlive, pollAlways: true })`) and,
when the kickoff is held, renders `HeldHandoffView.tsx`: the title "Held
handoff — kickoff not sent", the focus, the working directory, the handoff doc
with an **Open handoff doc** button, the kickoff text behind a disclosure,
**Start** and **Archive**. There is no Resume: a resume would start the agent
with a resume contract instead of its kickoff and leave the kickoff held.
Start POSTs the door with no text, and the door relaunches the ended session
through `ensureForkSessionReady(conv, sessionId, resume=false)` before it
delivers. When the session start or the delivery throws, the door restores the
hold and marks the fork failed; the panel re-reads the door, shows the held
view again with "The last start failed: <error>", and Start retries. (A
stranded delivery, where the text reached the pane unsubmitted, marks the fork
failed without restoring the hold; the session is alive then, so the panel
takes the live path.) The panel shows "no saved history"
only after the lookup answers `{ held: false }`: a pending lookup shows the
loading skeleton, and a failed one shows a retryable warning. The
pending-input feed also lists every unarchived held conversation (alive or
ended) with `heldKickoff: { since, focus? }`, so Awareness → Needs you shows
it under Waiting until it is started or archived.

**Undelivered kickoff (PAN-4242).** When a fork's kickoff delivery is
refused before any byte was typed, the kickoff becomes the conversation's held
kickoff. On Herdr that is the pre-paste `agent_blocked` refusal (the pane
already sits at a dialog such as Claude Code's folder-trust prompt) or a
prompt-guard refusal (`refusedBeforeTyping` in
`src/lib/terminal-backends/agent-pane-io.ts`). `assertForkDelivered` then
throws `ForkDeliveryRefusedError`, and `deliverForkSeed` stores the seed with
`restoreHeldKickoff`, which never overwrites a kickoff already held. Nothing
else is held, so the text is never sent twice: not a Herdr refusal after the
paste (`agent_blocked_after_paste`: a dialog appeared after the text was
pasted and it waits unsent in the composer), not a `stranded` turn, and not a
tmux menu block (tmux pastes before it finds the menu, so a tmux host keeps
the old behaviour and holds nothing). A Start with edited text that is refused
holds the edited text. The failed conversation shows as a held handoff with
**Start**, and `pan answer conv-<name>` can answer the dialog first. A resume
by respawn through `POST /api/conversations/:name/resume` delivers the held
kickoff once, in place of the `CONVERSATION RESUME` notice, and does so even
when `sendResumeContract` is false, since the kickoff is the work itself and
not the notice (`deliverResumeNoticeOrKickoff` in
`src/lib/overdeck/conversation-undelivered-kickoff.ts`, with `deliverForkSeed`
passed in as `deliverKickoff`). When that delivery fails, it restores the hold
and marks the fork `failed` with the error, as the Start door does, so the
panel shows the held handoff again instead of a fork spinner. A resume never
sends a kickoff whose fork request asked for a hold (`hold: true`, from
`pan handoff --hold`; `forkRequestedHold`); only Start sends that one. Resumes
started without a deliverer (message auto-resume, scheduled messages, the
Flywheel) send the resume notice and leave the kickoff held. For a Claude
harness, `deliverResumeNoticeOrKickoff` first waits for the resume surface to
settle (PAN-6224): a resume whose pane shows a blocking dialog (the
resume-summary gate, folder trust, the account dialog) or never settles
within 20 s skips the delivery outright — neither the kickoff nor the notice
is sent, and a held kickoff stays held for the next resume or Start.

`pan handoff --skill <name>` / `--pack <id>` write only the successor's
`conversations.skill_overrides` (PAN-4486's per-conversation skill layer) —
`src/lib/skill-overrides/conversation-flags.ts` resolves the requested names
against the skill and pack catalogs and merges them on top of the inherited
map; no global, project, or issue skill store is touched.

## Developer Notes

The fork pipeline lives in `src/lib/overdeck/conversation-forks.ts`; the seed and session helpers it calls live in `src/lib/conversations/summary-fork.ts`.

Every fork mode (`plain`, `summary`, `handoff`) stamps `parent_conversation_id`
with the source UUID in `createConversation`, except a fresh handoff, which
creates a root. This field controls current list nesting. In the Command Deck a
successor shows **Continued** on its meta line, a link to its source whose
tooltip reads `Continued from <source title>`; the one successor the thread
heads to shows **Latest**, and another successor of the same source is a **Side
branch** (PAN-7110). The details card lists the whole path of sources. They are
not lane rows: their gauntlet lane columns remain null.

### Moving successors without losing history

`PATCH /api/conversations/:name` accepts either relationship operation:

```json
{ "operation": "detach" }
```

```json
{ "operation": "detach-successors" }
```

Single detach clears the target's current parent. Bulk detach clears all direct
non-lane children, including archived, pending, held, and failed successors.
Grandchildren stay with their immediate parents; actual lane rows stay attached.
A bulk parent may itself be a lane. The transaction validates every candidate
before writing any, so a read-only child rejects the whole bulk operation.

Both return `{ "success": true, "changedNames": ["child"], "count": 1 }`.
Repeating the operation returns an empty array and count zero. The existing
write guards still reject vault and released records with 409; single detach
also rejects an actual lane with 409. Missing targets return 404. Invalid
operations, extra fields, or mixed title/operation payloads return 400. Existing
title-only PATCH requests, including empty-body no-ops, keep their behavior and
authorization. The door is `src/lib/overdeck/conversation-detach.ts`.

The first detach fills `original_parent_conversation_id` with the current parent
UUID and `original_parent_label` with its title-or-name snapshot. These historical
fields never change on repeat. The original UUID deliberately has no foreign
key: explicit vault source removal can leave it dangling. Ordinary name reuse
retains a source referenced by either current or historical ancestry.

The shared projection exposes `originalParentConversationUuid`, the resolved
numeric `originalParentConversationId` (null when missing), and
`originalParentLabel`. About displays the label independently of summary state,
and links only when the source resolves. Its indexed `directSuccessorCount`
includes archived direct non-lane children, so an archived-only group still
has a bulk menu action. A member's summary counts the displayed rows it holds,
or, when it is closed, the rows it hides; archived children are counted apart,
on the archived line (`archivedChildCount`).

Operational ancestry follows the current parent first, then the original UUID.
`resolveEffectiveLauncher` rejects missing or cyclic history, preserving lane
restrictions after detach. Lifecycle close-out also follows historical ancestry,
but treats unresolved roots conservatively and keeps them. A true root has
neither relationship.

Detachment changes only current parent and first provenance. It leaves titles,
transcripts, session identity, fork requests, handoff targets, runtime and triage
fields intact. Fork completion and recovery do not reattach a moved successor.
The frontend refetches existing list/details queries after success, preserving
selection. The focus target is resolved through section roots and descendants,
including a nested parent whose last pending successor was detached in bulk.
A collapsed Settled or Snoozed destination expands before the owning virtual
list scrolls the refreshed row into view and restores focus. The selected parent
stays visible even if its containing group returns to its collapsed default. Both steps
leave focus alone if the user moved elsewhere while the request was pending.
Filters remain in force; future idle-settle grouping follows the new
display hierarchy. Writable database initialization compiles the conversation
projection after schema top-ups; missing required columns fail initialization
and close the handle so the next open can retry the upgrade.

Key functions:
- `handleConversationSummaryFork()` (`src/lib/overdeck/conversation-forks.ts`) — request handler; reserves the new session with `reserveSummaryForkSession()`, then starts the pipeline with that `sessionId`
- `runForkPipeline()` (`src/lib/overdeck/conversation-forks.ts`) — receives the reserved `sessionId` (`recoverStuckForks()` passes the persisted one after a restart) and orchestrates seed generation, spawn and summary injection; a `fresh` fork takes a dedicated branch that never resolves the source session file
- `reserveSummaryForkSession()` — reserves the new session id and file path
- `requestHandoffFromAgent()` — live-agent handoff prompt delivery, doc/sentinel polling, and validation
- `validateHandoffDoc()` — handoff document contract check
- `generateSummaryForFork()` — calls the LLM summarizer with fork-specific settings
- `generateFallbackSummary()` — heuristic summary when LLM is unavailable
- `copySessionFromCompactBoundary()` — raw JSONL copy with thinking sanitization for plain fork
- `fork-source-session.ts` — leaf module holding `resolveForkSourceSessionFile()`/`resolvePlainForkTargetSessionFile()`, extracted out of `conversation-forks.ts` (PAN-4565 WI-1)
- `fork-fresh.ts` — leaf module holding `freshStartTitle()` and `freshStartLaneRefusal()` (PAN-4565)
