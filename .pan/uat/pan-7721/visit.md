# Test machine, tunnel and the operator's visit (WI-3)

2026-12-28, times in UTC.

## Machine G

- Home `~/.overdeck-google-chat-check`, link `/tmp/odk-gc`, port 3415, tmux socket `overdeck-gc`, wrapper `gc`. Built from this branch at `860ecc6bfff`, whose product code is `main` d2acac80903 (with #7720). Deacon on.
- `config.yaml` is a copy of the main one without `tracker_keys` and `integrations`, and with Traefik off. **Also changed on G:** no `mcp` section, because the copy turned on Public MCP with the main dashboard's relay hostname; `harnesses.auto_update: false`; speech off.
- The main `config.yaml` and `projects.yaml` have the same SHA-256 digests before and after.
- **Deviation:** the project has the prefix `GCC` and its own clone, not `OGC`. PAN-7779 left an open pull request on `feature/ogc-1` in the same repository, and G must not take it over.
- **Deviation:** the repository has no CI job. GitHub answered 404 when the workflow file was sent, because the token has no `workflow` scope. A commit status `live-check` can stand in, as in PAN-7779.

- **Problem found at 20:43:** G read `~/.overdeck.env`, saw the operator's real issues, and its deacon tried to close out two of them. GitHub's look budget refused every attempt, and nothing was changed. Since 20:44 the wrapper `gc` puts an empty file over it with `bwrap`, for G's processes only, as PAN-6604 does. G then listed 3 issues, all its own.

## One run from start to pull request

| Time | What happened |
| --- | --- |
| 19:19:46 | `gc pan start` for the new test issue #4 |
| 19:19:52 | Planning session `planning-gcc-4` started |
| 19:21:01 | Plan finished |
| 19:21:11 | Work agent `agent-gcc-4` started by itself |
| 19:21:34 | Pull request #5 on `feature/gcc-4` opened |
| 19:22:14 | Review approved it. It was not merged. |

## The public address

Proven on 2026-12-29, before the operator was asked for a Google account.

- The operator approved G's sign-in at 00:15:02. The account and the machine list show it as `google-chat-check (PAN-7721 test)`.
- `gc npx tsx scripts/anywhere/relay-forward.ts 3416` opened G's own address at overdeck.ai's relay, `https://<label>.mcp.overdeck.ai`, with a valid certificate after 12 seconds. No DNS record was needed.
- Requests from the public address to `google-chat-live-check.ts record` on 127.0.0.1:3416:

| Time | Requests | Result |
| --- | --- | --- |
| 00:15:43 | 3 | Two were answered. **One `POST` timed out while it connected**, about 8 seconds after the relay had opened. It did not happen again. |
| 00:16:19 | 13 `POST` without a token, 4 `GET` of an unknown path, 12 of them at once | All `POST` 401, all `GET` 404, each within 1.1 s. The recorder printed one line for each `POST` and wrote no file. |

- **Deviation:** the plan names a `cloudflared` quick tunnel. From 19:24 to 20:16 on 2026-12-28 no `trycloudflare.com` name could be reached, also with the newest `cloudflared`. The Flywheel chose the relay.

## The question

- The first list was posted on [#7721](https://github.com/eltmon/overdeck/issues/7721#issuecomment-8168986468) and withdrawn before any question was sent. The paid Workspace account in it does not make Overdeck usable in a space of personal Google accounts.
- Question `q-45dc2a24`, sent on 2026-12-29 after the dark deploy, links [the new list](https://github.com/eltmon/overdeck/issues/7721#issuecomment-8169083957): try it for free with a personal account first, start the paid trial, or not now. See D-13 of the plan.
- `q-45dc2a24` was withdrawn without an answer: a partner offers an account in their Workspace. The new question links [the third list](https://github.com/eltmon/overdeck/issues/7721#issuecomment-8169139039). Nothing is made before the partner's yes. See D-14 of the plan.
- `q-a7a77c32`: the partner said yes, but could not open Google Cloud. Nothing was made there. The operator then chose their personal account (D-15), through the Flywheel.

## A second space

At 02:11:13 on 2026-12-29 the maker's account added the app to a second space, which is not the test space. The recorder answered the one mention with "Recorded."; no agent and no model read it. The Flywheel had not done it and asked the operator.

Since 02:13:04 a filter before the recorder lets only the test space and direct messages through. Anything else gets an empty answer and is not stored. The two masked records of that space were deleted.

At 02:37:46 Google's own list of the app's spaces still held "test", one direct message and one other space.

## The question for the switch

`q-fda46372`, sent at 02:54 on 2026-12-29 in place of `q-700c1d7b` (02:37), because the second sign-in had shown that others can connect. With [all facts](https://github.com/eltmon/overdeck/issues/7721#issuecomment-8171932106): Google Chat on at overdeck.ai for machine G in the space "test" only (D-17 of the plan).
