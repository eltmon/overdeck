# PAN-6619 live check (WI-3)

**State on 2026-12-28: the operator said yes; Public is still off, waiting for two sign-ins.**

- `https://overdeck.ai/privacy` and `/terms` answered 200 at about 12:57 UTC.
- Yes: `q-ec9f07ef`, "A: Yes, make it public", delivered about 13:31 UTC. It covers turning Public off again if a check
  fails.
- Neither Linear nor GitHub was signed in in Overdeck's browser (`agents` profile), so `q-ef9a98a1` asks for the
  sign-ins only.
- PAN-7694 merged; main synced into the branch and `dist/` rebuilt (2026-12-28 14:33 UTC).
- Worker: redeployed 2026-12-28 13:36:14 UTC, version `f9b0b998-835d-46cf-84af-acad92fa8c74` (`d9ccbdc7f21`,
  PAN-7699). The `services/connect` commits on main that it lacks are Google Chat (PAN-7672, PAN-7717, PAN-7719).
  No Linear route file changed. Check the active version again right before the change.
- `q-ef9a98a1` was answered "Done, I signed in" (about 15:38 UTC), but the `agents` profile showed Linear and GitHub
  still signed out. `q-32a717cb` asks again, with two tabs open. Sign both out of the shared profile after the check.
- Both test servers are still stopped; start them after the sign-ins.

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

## Still to do, in order

**When the page is online**

1. Update the question in the PRD's WI-2 before asking: its sentence "overdeck.ai has no privacy page" is then false.
   Keep the context under 600 characters and each effect under 240.
2. A free browser tab is needed for the sign-ins. On 2026-12-27 all 32 tabs belonged to others.
3. Ask the operator, with the sign-in request. Only the delivered answer to that question is a yes.

**After the yes**

4. Start both servers. Sign machine B in with `pan account login` and restart it. Check three machines online.
5. Create workspace `Overdeck Check B`, team `LCB`, and its API key. Put the key in B's `tracker_keys.linear` and
   restart B before any delegation: without it B reads another workspace through the host's `LINEAR_API_KEY`.
6. Take A's baseline again, then WI-3 steps 1 to 6: **Public** on (waits for PAN-7694), install on B, delegate, revoke,
   check A, clean up.
7. Only after all checks pass: the guide, `docs/LINEAR-AGENT-LIVE-CHECK.md`, `docs/CONNECT-SERVICE.md` and
   `changelog.d/pan-6619.md`.

## Traps seen so far

- A test server loads the host's `~/.overdeck.env`, whatever its `OVERDECK_HOME`.
- Start a test server with a clean environment. From an agent shell it would inherit the agent's variables.
- Machine A starts its backlog sequencer agent at boot. Stop it with `lc pan kill sequencer-llc`.
- Stopping a test server leaves its tmux server and sessions running. Stop them on the machine's own tmux socket.
