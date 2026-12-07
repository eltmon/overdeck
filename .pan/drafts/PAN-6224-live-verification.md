# PAN-6224 live verification (WI-11)

Run on 2026-12-06 against a real Claude Code 2.1.337 binary, with this branch's TypeScript source
loaded directly through `npx tsx` (no build step needed — the module graph loaded cleanly, so the
tsx fallback was not used). Login used throughout: `operator@example.com` (the real address is
redacted in this file; placeholder UUIDs follow the PRD's `00000000-0000-4000-8000-…` convention).

## Setup

- **Source transcript.** `ef91fae9-d1da-4b4a-9495-3a145fa553c8.jsonl`, the planning agent's own
  (ended) session for this issue, in
  `~/.claude/projects/-home-eltmon-Projects-overdeck-workspaces-feature-pan-6224/`. Never edited —
  only copied.
- **Isolated tmux.** A private socket, `tmux -L pan6224verify`, separate from every other tmux
  session on the host. No keys were ever sent into the probe pane: only `capture-pane` (read) and
  `kill-server` (terminate) were used. Each run ended with `kill-server`, confirmed by
  `list-sessions` failing with "no server running" immediately after.
- **Probe script.** A short `npx tsx` script importing `waitForClaudeResumeSurface` directly from
  `src/lib/overdeck/claude-readiness.ts` on this branch, with `read` wired to
  `tmux -L pan6224verify capture-pane -t probe -p` and `probe` fixed to `async () => 'alive'`.
- **Cleanup discipline.** Every file this run created under the Claude project dir was deleted by
  its literal path (no shell variables in `rm`) once its check was done; `ls` of the project dir
  before and after the whole run shows the same two files (the original transcript and this
  session's own, untouched).

## Part A — dialog path (AC1)

1. Copied the source transcript to `5aedc63b-e5a7-4e53-8f34-05c141460984.jsonl` in the same
   project dir. `sed` rewrote every `"accountUuid":"<the real login's uuid>"` inside
   `"type":"session-owner"` records (87 occurrences) to
   `"accountUuid":"00000000-0000-4000-8000-000000000001"`, in the copy only.
2. `tmux -L pan6224verify new-session -d -s probe -x 120 -y 40 -c <this workspace>
   "claude --setting-sources local --settings '{\"disableAllHooks\":true}' --resume
   5aedc63b-e5a7-4e53-8f34-05c141460984; echo HARNESS-EXITED; sleep 600"`.
3. The pane drew Claude Code's account dialog within a few seconds:

   ```
   This session belongs to another account

   Started as    another account
   Logged in as  operator@example.com

   ❯ Exit Claude Code
     Change login
     Copy to operator@example.com and continue


   Enter to confirm · Esc to exit
   ```

4. The probe script (`read` = `capture-pane -p`, `probe` = `async () => 'alive'`) printed:

   ```
   RESULT: {"kind":"blocking-menu","title":"This session belongs to another account"}
   ```

5. 30 s later, `capture-pane` still showed the same dialog, the pane had no `HARNESS-EXITED`
   line, and `tmux -L pan6224verify list-sessions` still reported the `probe` session. No key was
   ever sent to the pane.
6. Cleanup: `tmux -L pan6224verify kill-server` (confirmed: `list-sessions` then failed with "no
   server running"), then `rm` of the copy's literal path. No `Escape` or other keystroke was sent
   — the branch's own rule against driving a dialog with keystrokes applies here too.

**Result: pass.** `waitForClaudeResumeSurface` detects the account dialog, in guard mode, through
a real Claude Code binary, and the harness survives 30 s with nothing typed.

## Part A — composer path (AC2)

1. Copied the same source transcript, unmodified, to
   `5f9c8d15-3de6-45da-a6e6-948eb6db1992.jsonl`.
2. Same `tmux -L pan6224verify new-session` command, with `--resume
   5f9c8d15-3de6-45da-a6e6-948eb6db1992`.
3. The pane settled on an ordinary composer (top rule, `❯ `, bottom rule, the auto-mode status
   line):

   ```
   ──────────────────────────────────────────────────────────────── planning-pan-6224 ─
   ❯
   ────────────────────────────────────────────────────────────────────────────────────
     ⏵⏵ auto mode on (shift+tab to cycle) · ← 1 agent
   ```

4. The same probe script printed `RESULT: {"kind":"composer"}` well within the 20 s timeout.
5. Cleanup: `tmux -L pan6224verify kill-server` (confirmed no server remained), then `rm` of the
   copy's literal path. Again, no key was sent to the pane.

**Result: pass.**

## Part A — Herdr read-only check (AC2)

`herdr pane current` named this work agent's own pane, `w313:p3`. A background shell read it with
`herdr pane read w313:p3 --source visible --lines 40` a few seconds after this agent stopped
issuing tool calls (so the pane showed its own idle composer, not a busy spinner), with no write
call of any kind. Feeding that captured text into `claudeComposerVisible` from this branch
printed:

```
claudeComposerVisible: true
```

The captured screen's bottom structure was a rule, `❯`, a rule, then 4 status rows (model/cwd,
ctx/cost, 7-day usage, the mode line) — the same four-row Herdr status line D-4's own evidence
section measured, now reproduced live.

**Result: pass.**

## Isolation and cleanup, confirmed

`ls ~/.claude/projects/-home-eltmon-Projects-overdeck-workspaces-feature-pan-6224/` before and
after this run both show exactly `ef91fae9-…jsonl` (the source, untouched) and this session's own
`8f85279b-…jsonl`. No `tmux -L pan6224verify` server remains (`list-sessions` fails with "no
server running"). No key was ever sent to either probed pane.

## Part B — post-deploy host checklist (for the Flywheel/operator after `pan reload` ships this)

After this branch's code is live on the host dashboard:

1. Start a throwaway Claude Code conversation and send "hi"; wait for a reply, then stop it.
2. Rewrite that conversation's own transcript's `"type":"session-owner"` `accountUuid` fields to
   `00000000-0000-4000-8000-000000000001`, **in place** — this transcript is throwaway, created
   for this check alone, unlike Part A's copy-only rule for a real transcript.
3. Click **Resume** with "Send resume message" ticked. After 30 s: the conversation is alive, the
   card lists **Exit Claude Code / Change login / Copy to … and continue**, and no text was typed
   into the pane.
4. From the card, answer **Copy**, then **Continue** on the confirmation that follows. Within one
   lifecycle poll, the conversation's `claudeSessionId` follows the new session id the Copy wrote.
5. Stop and resume the conversation again: no dialog appears (the new session is this account's
   own), and the resume notice delivers normally.

Record the outcome of each of these five steps (pass/fail, and the session ids involved) as a
comment on this issue or in the PR thread once run.
