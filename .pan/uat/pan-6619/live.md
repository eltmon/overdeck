# PAN-6619 live check (WI-3)

**Result on 2026-12-28: passed. Public is on, and a second Linear workspace installed, ran and revoked without affecting the first.** Run log below.

## Why it waited

overdeck.ai has no privacy page or terms (PAN-7694). The Flywheel said on 2026-12-27 that the page comes first:

- Do not turn **Public** on before `https://overdeck.ai/privacy` is online. A merged PAN-7694 is not enough: check that
  the address answers 200.
- Do not turn it on without the operator's yes in words.
- Ask the operator again only when the page is online. The first question (`q-35cd23a8`) was withdrawn unanswered.

## Done without Public

Both machines were prepared (`preflight.md`). Then the baseline of machine A, before any change:

- `lc pan integrations list --json`: `active`.
- A mention on `LLC-2`, posted with the test workspace's own API key. Comment `ef756800-8a69-4027-b5b7-792b403bfd61` at
  23:27:42.704 UTC, session `3dd97f14-4fb4-4fcf-b6e5-085cce138fb2`, final status `complete`.

  | Activity | Type | Time (UTC) | Overdeck's fixed text |
  | --- | --- | --- | --- |
  | `bcb33d9a-d51b-4abf-b845-78016c94cc22` | thought | 23:27:43.512 | "Sent to `<label>`." |
  | `ff8f50b7-3c14-417b-b7ab-94fe3e711da5` | thought | 23:27:43.862 | "Looking into your comment on LLC-2 in Linear live check." |
  | `5216647f-76d4-4eff-87e1-a75b7c5be11e` | response | 23:27:54.703 | (not recorded) |

This shows that A's install still works 13 days after it was made. It does not replace the baseline that must be taken
again right before the change.

Both test servers, their tmux servers (`overdeck-lc`, `overdeck-lcb`) and the mention conversation were then stopped.
The homes, the install and the project clones are kept. `preflight.md` says how to start a server again.

## Run, 2026-12-28 (times in UTC)

The operator asked for the browser steps in their own Google Chrome. Work agents start with `--no-chrome`, so a
conversation with Claude in Chrome did the clicks (no screenshot of a secret page). Overdeck's browser tabs and the
`localhost` sign-in links are not used.

### Before the change

- Yes: `q-ec9f07ef`, "A: Yes, make it public", delivered about 13:31. It covers turning Public off again if a check fails.
- Privacy page and terms online (200). Worker `f9b0b998` (`d9ccbdc7f21`, deployed 13:36). The `services/connect` commits on
  main that it lacks are Google Chat only; no Linear route file changed.
- Test machines built from this branch with main merged (version 0.102.0).
- Machine B signed in to the operator's overdeck.ai account (device flow, 19:15), then restarted. `pan machines
  directory` listed the three machines `online`, with no `machine_limit` error.
- Workspace `Overdeck Check B` created (`e1afb588-1d00-4d8b-890b-3e4fbe611452`, team `LCB`, region United States). Its
  personal API key went from Linear's copy button through the clipboard into B's config (mode 0600); the clipboard was
  then cleared.
- Baseline of A, 19:18: install `active`, `installedAt` 2026-12-14T15:30:34.913Z. Comment
  `9094a059-1786-491e-b8c1-a9c9423e7bbf` on `LLC-2`, session `8a991150-ae40-44fe-ace4-ff8a58f3eb34`: "Looking into your
  comment on LLC-2 in Linear live check." at 19:18:35.210, response at 19:18:42.829.

### 1. Public on: passed

- Saved about 19:19:53: application menu, **Edit application**, checkbox **Public** ("Allow this application to be
  installed by other workspaces"), **Save**. No other field was edited.
- The page's "Availability" went from "Private to this workspace" to "Publicly available", also after a reload. Notice:
  "Application updated". No confirmation dialog, review or listing request, payment or refusal.
- The checkbox stays enabled, so Linear appears to allow turning it off again. Not tried.
- A's install afterwards: `active`, same `installedAt`.

### 2. Install on the second workspace: passed

- Started from B's panel: `http://127.0.0.1:3412`, **Settings → Anywhere → Integrations → Install Linear**. The panel asked
  for no sign-in.
- The first Linear screen opened preselected on the workspace `Overdeck` and was switched to `Overdeck Check B`; the
  second screen was already on it. Both say "Authenticating with your Overdeck Check B workspace".
- No refusal, warning or review request. Both screens carry Linear's standard notice that data shared with Overdeck falls
  under Overdeck's own terms and privacy policy.
- Final page: "Overdeck installed" / "Overdeck is installed in Overdeck Check B. Delegate an issue to Overdeck, or mention
  it, to start."
- `lcb pan integrations list --json`: workspace `e1afb588`, `active`, `installedAt` 2026-12-28T19:21:52.592Z, target
  `1baaa153-…` (B). The list is per overdeck.ai account, so it also shows A's install (`2bc0f8d3`, target `c8d3da11-…`).

### 3. Delegation on the second workspace: passed

- `LCB-1` (`732c8b42-bf5a-4f43-91f3-b3f63ebaabf7`) delegated to Overdeck at 19:22:38.806 with B's workspace key
  (`issueUpdate` `delegateId`), as in the first live check.
- Session `ab519f5e-8ccf-4778-b7ea-f89bc2f75aef`, created 19:22:39.012: "Sent to `<label>`." at 19:22:39.751, then
  "Starting LCB-1 in Linear live check B." at 19:22:40.048.
- `lcb pan status`: `planning-lcb-1` running.
- A was unchanged: the same stopped agents, the same workspaces, 0 recorded requests.
- `lcb pan kill LCB-1` stopped the agent (19:22:59).

### 4. Revoke in the second workspace

- **Settings → Applications → Authorized applications → Overdeck → Revoke access**, confirmed about 19:23:27. Dialog:
  "Revoke access for "Overdeck"?" / "This will revoke all existing tokens for "Overdeck". You cannot undo this action."
  Notice: "Tokens revoked". After a reload, Linear lists no authorized application in that workspace.
- B's install was still listed at 19:24:21 and gone at 19:24:31, 64 s after the revoke (limit: 2 minutes).

### 5. The first workspace after the revoke: passed

- A: still `active`, `installedAt` 2026-12-14T15:30:34.913Z.
- Comment `c9c27a8b-9f33-49fa-b42c-b2c3b4149b44`, session `160187ad-258b-414f-b9c3-c93f6f47a0a3`: "Looking into your
  comment on LLC-2 in Linear live check." at 19:23:49.939, response at 19:24:02.587. No agent started on A.

### 6. Cleanup

- Machine B signed out of overdeck.ai (`lcb pan account logout`). Its directory entry stayed, and the free limit of three
  machines counts offline ones, so it was removed on `https://account.overdeck.ai/account` (only the form for environment
  `1baaa153-…`). `pan machines directory` then listed two machines.
- Both test servers stopped by the pids on 3411 and 3412, then their tmux servers. Six processes of A's mention
  conversations survived that and were stopped by pid.
- Kept: A's install and both homes. The throwaway workspace `Overdeck Check B` and its personal API key (stored only in
  B's config, mode 0600) still exist; the operator can delete the workspace.
- Main dashboard: `tracker_keys.linear` SHA-256 equal to `preflight.md`.

## Traps seen

- A test server loads the host's `~/.overdeck.env`, whatever its `OVERDECK_HOME`.
- Start a test server with a clean environment. From an agent shell it would inherit the agent's variables.
- Machine A starts its backlog sequencer agent at boot. Stop it with `lc pan kill sequencer-llc`.
- Stopping a test server leaves its tmux server and sessions running. Stop them on the machine's own tmux socket.
