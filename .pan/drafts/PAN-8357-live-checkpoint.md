# PAN-8357: live proof with a copy (WI-3), 2026-12-31

## Result

`resumeAgent` of this branch resumed a copy of the old session on tmux and on Herdr: `success: true`,
`messageDelivered: true`, and the message is a user record in the copy. The late-question wrapper answered the
question once on both backends. The original transcript is unchanged and the copied login is removed.

**One finding changed the code.** The plan says that option 1 compacts from a stored summary in 0.1 s. That is not
always so. The first run compacted from scratch for 36.4 s. The message typed meanwhile was only queued, delivery
typed it again after its 30 s wait, and the copy got it **twice**. A compaction longer than both waits (about 60 s)
would have failed the resume. The resume now waits for the "Compacting conversation…" line to go (at most five
minutes). The run with the wait and a 33.6 s compaction got the message once.

## Versions and setup

- Claude Code 2.1.358, herdr 0.9.1, branch `feature/pan-8357`.
- Source: the session of PAN-7821 (324,390 tokens, last turn 2026-12-30 16:42 UTC) with its `precompact.json`.
  Each run used a new copy with its own session ID and work folder.
- A new `HOME` and `OVERDECK_HOME` in the session scratchpad, its own tmux socket folder and its own Herdr server
  (`overdeck-f6ba34bb`). The live dashboard, tmux server and Herdr server were not touched;
  `OVERDECK_DASHBOARD_URL` pointed at a closed port.
- Agent `agent-pan-999357`, role `work`. The hook program was built from this branch (`npm run build:scripts`).
- The login copy had **no refresh token** (a change to the plan's step 3), so the copy could not rotate the real
  one. It was copied again every 60 s.
- `resumeAgent('agent-pan-999357', 'Reply with the word ok.', { allowHost: true })`.

## The screens

Before the answer (the same in every run):

```
  This session is 1d 3h old and 324.4k tokens.

  Resuming the full session uses a lot of your usage limits. Resuming from a summary uses less.

  ❯ 1. Resume from summary (instant, recommended)
    2. Resume full session as-is
    3. Don't ask again

  enter to confirm · esc to cancel
```

After the answer: `❯ /compact`, then either the composer at once (stored summary) or
`✽ Running PreCompact hooks…` and `✽ Compacting conversation… (0s)` with the composer under it (from scratch).

## Step 5: `resumeAgent`

Times are UTC. "Ready" is the SessionStart hook.

| Run | Backend, permission mode | Ready | Question seen | Question gone | Compaction | Returned | Message records |
|---|---|---|---|---|---|---|---|
| `tmux-resume`, **before the wait** | tmux, `manual` | 20:23:03.865 | 20:23:04.067 | 20:23:04.895 | 36,376 ms | 20:23:41.871 | **2** |
| `tmux-stored` | tmux, `bypass` | 20:24:53.469 | 20:24:53.654 | 20:24:53.829 | 18 ms | 20:24:55.473 | 1 |
| `tmux-compact` | tmux, `bypass` | 20:25:37.696 | 20:25:37.875 | 20:25:38.118 | 21 ms | 20:25:40.777 | 1 |
| `tmux-full`, with the wait | tmux, `manual` | 20:26:35.390 | 20:26:35.546 | 20:26:35.724 | 33,568 ms | 20:27:10.859 | 1 |
| `herdr-resume` | Herdr, `bypass` | 20:27:37.037 | 20:27:37.800 | 20:27:38.105 | 20 ms | 20:27:40.987 | 1 |

Every run returned `{"success":true,"messageDelivered":true}`. The question came 156 to 763 ms after the hook.

- `tmux-resume` ran before the wait existed. Its transcript has two `queue-operation enqueue` records, at
  20:23:05.991 and 20:23:36.999.
- **Why one compaction uses the stored summary and another does not is not proved.** Both from-scratch runs were in
  `manual` mode (scratch `claude.permissionMode: auto`, or the first launch of the scratch home) and all
  stored-summary runs were in `bypass` mode. The summary was made in `bypass` mode. `tmux-stored` also gave the copy
  the hook command of the scratch home; `tmux-compact` showed that this makes no difference.
- A copy whose `precompact.json` points at records that do not exist showed **no question at all**.

## Step 6: `deliverPastResumeQuestion` alone

The generated launcher ran in a new pane. The script watched the screen and called delivery as soon as the question
was on it, with no wait and no look before the delivery.

| Backend | Question seen | First delivery | Second delivery | Message records |
|---|---|---|---|---|
| Herdr | 20:28:04.311 | 20:28:04.745: `refused: agent_blocked`, nothing typed | 20:28:08.073: `ok` | 1 (20:28:08.042) |
| tmux | 20:28:20.122 | 20:28:20.202: `MessageDeliveryFailed`, "Nothing was typed" | 20:28:24.732: `ok` | 1 (20:28:22.705) |

Both ended `delivered: true` with two delivery calls and one answer between them.

## End of the proof

- Original transcript and `precompact.json`: size, modification time and SHA-256 are the same before and after
  (12,034,897 and 27,283 bytes).
- The copied `.credentials.json`, the transcript copies and both scratch homes are deleted. The scratch Herdr and
  tmux servers are stopped.
