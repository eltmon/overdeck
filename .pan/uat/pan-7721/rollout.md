# Dark deploy (WI-2)

2026-12-28, times in UTC. Both Workers run `main` af0349054bef3ab4b4955746d753e421dacfa2a1, and Google Chat is off. Nothing had to be put back.

`linear-live-check.mjs health` failed in its fourth step right after the deploy, because it was run without Linear's webhook signing secret. The secret was in the home of the Linear test machine. With it all four steps passed at 20:42:55, see below.

## The yes

- Question `q-5639a9cd`: "Publish the Google Chat privacy text and deploy both overdeck.ai Workers now? Google Chat stays off." It linked [the list of what goes online](https://github.com/eltmon/overdeck/issues/7721#issuecomment-8161626130) with the commit af0349054be.
- The operator's answer: "Publish and deploy".
- CI on af0349054be had passed. The commit is the merge of [#7834](https://github.com/eltmon/overdeck/pull/7834) (PAN-7794).

## What each Worker received

Both ran d9ccbdc7f21 before.

| Commit | Issue | account | connect |
| --- | --- | --- | --- |
| a158200c289 | #7672, Google Chat part 1 | yes: the owner check accepts Google Chat's return address | yes |
| f12635455e8 | #7717, part 2 | | yes |
| 73e93ed08ab | #7718, part 3 | | yes |
| 43eab3548cf | #7719, part 4 | | yes |
| c39b95e98df | #7720, part 5 | | yes |
| af0349054be | #7794, nothing stays after a disconnect | | yes |

## Steps

| Time | Step |
| --- | --- |
| 19:52:19 | [overdeck-landing#24](https://github.com/eltmon/overdeck-landing/pull/24) merged through the Flywheel, because this agent may not merge |
| 19:52:46 | `render-legal.mjs --check https://overdeck.ai/privacy docs/legal/privacy.md` printed `ok`, before the first deploy |
| 19:52:54 | `overdeck-account` deployed: version 5b1f7d10-37c5-49b6-9146-c99924d4c865, before 8fa980f0-0c68-4d78-8e1c-898cf8aa46a4 |
| 19:53:21 | `overdeck-connect` deployed: version b26254e9-e3e9-425e-bdfa-56a8f33189ba, before f9b0b998-835d-46cf-84af-acad92fa8c74 |

Both came from a detached worktree at af0349054be, with the message "PAN-7721: deploy main af0349054be". No migration was pending.

## Checks after the deploy

`npx tsx scripts/anywhere/google-chat-live-check.ts health --expect dark`:

```
ok   healthz (HTTP 200, googleChat false)
ok   install (HTTP 503 google_chat_not_configured)
ok   events-without-token (HTTP 503 google_chat_not_configured)
ok   account-owner-check (HTTP 400 names state)
exit 0
```

`node scripts/anywhere/linear-live-check.mjs health`:

```
ok   healthz
ok   install-unconfigured
ok   webhook-bad-signature
FAILED webhook-stale: no webhook secret
exit 1
```

The same with `--webhook-secret-file`, at 20:42:55:

```
ok   healthz
ok   install-unconfigured
ok   webhook-bad-signature
ok   webhook-stale
exit 0
```

- `smoke-hosted.mjs`: exit 0. Sign-in gives out a device code. No complete sign-in was made at that time.
- The linked machine is online, and the Linear connection is active.
- Slack and Jira are off, as before the deploy.
- For less than a minute after the deploy, single requests still got the old version's 404 for `/i/google-chat/install`. At 19:54:20, 60 of 60 requests got the new version's 503.

## Later the same day

PAN-6604 set the three Slack secrets on top of this deploy. `overdeck-connect` now runs version 08053f30-84e6-4eb1-835e-1d088225b04e with the same code. **A rollback to b26254e9 or older would switch Slack off**, so tell the agent of PAN-6604 first.

On 2026-12-29 two sign-ins on `overdeck-account` failed with 502 at about 00:16:50 and 00:17:00, and the next one worked at 00:18:30 on the same version. The cause is not this deploy, but GitHub's answer was not kept: [#7872](https://github.com/eltmon/overdeck/issues/7872). Complete sign-ins had worked at 00:14:57 and 00:15:02.

## The account service again, with the sign-in log

The operator's yes: question `q-e044150c`, "Yes, put both live": one sentence on the privacy page, and `overdeck-account` from main 54318303c1a (PAN-7872). `overdeck-connect` was not deployed. What else it shipped: an import clean-up and a newer wrangler (PAN-7804). No migration.

| Time (2026-12-29) | What happened |
| --- | --- |
| 02:09:00 | [overdeck-landing #32](https://github.com/eltmon/overdeck-landing/pull/32) merged by the Flywheel, one added line |
| 02:09:17 | The public privacy page equals `docs/legal/privacy.md` of 54318303c1a; the deploy starts |
| 02:09:32 | `overdeck-account` deployed: version 412c28f1-323c-40e8-8934-89a80591bdf7, before 5b1f7d10-37c5-49b6-9146-c99924d4c865 |
| 02:09:48 | Both services healthy, a device sign-in starts, 3 machines online and Linear and Slack connected as before |
| 02:09:49 | One sign-in with a made-up code: 502, "GitHub refused the sign-in", with "Try again" |
| 02:12 | The Flywheel read the stored log in Cloudflare: exactly 1 entry, `github-callback`, `refused`, `bad_verification_code`. Its address has no query. No code, state, cookie or IP address, and no entry for a plain request |

A normal sign-in with GitHub on the new version worked at 03:14:25, when the test machine was connected. A first try at 03:02:50 got a 429 from GitHub.

## The Linear delegation

Passed. A new issue in the test workspace was delegated to Overdeck at 20:43:19.765, with the workspace's own key as in PAN-6150. The connect Worker ran version 08053f30, which has the code of this deploy.

| Time | What Linear showed |
| --- | --- |
| 20:43:19.838 | the delegation |
| 20:43:20.868 | "Sent to `<machine>`." |
| 20:43:21.086 | "Starting LLC-7 in Linear live check." |

The test machine started planning. The run was then stopped with `pan kill`.

## Google Chat switched on

The operator's yes: `q-fda46372`, "Yes, for the test only" (machine G, space "test").

| Time (2026-12-29) | What happened |
| --- | --- |
| 02:55 to 02:57 | Google's list still showed the app in a second space, so nothing was switched on |
| 02:58:50 | The app was removed there |
| 02:59:10 | Google's list: one direct message, no space |
| 02:59:18 | The four `GOOGLE_CHAT_*` values set in one request with `wrangler secret bulk`: `overdeck-connect` version 27cc6810-ab21-4135-a6da-f4c9e6e245fa, before 08053f30-84e6-4eb1-835e-1d088225b04e. The code is the same |
| 02:59 | `health --expect live`: `ok healthz (HTTP 200, googleChat true)`, `ok install (HTTP 400)`, `ok events-without-token (HTTP 401 bad_token)`, `ok account-owner-check (HTTP 400 names state)` |
| 02:59 | All 17 secret names from before are still there. The answers of Linear and Slack are the same as before |
| about 03:01 | The Flywheel changed the app's endpoint to `https://connect.overdeck.ai/i/google-chat/events` |

Linear was in the account's list of connections at 02:55:49 and was not at about 02:59:40. By agent-pan-6604's times this was not the switch: the machine that the connection belonged to was gone from the account by 02:59:12, before the new version, and removing a machine also removes its connections. The operator had removed that machine. Nothing needs a repair.

## Google Chat switched off again

The yes covered the test only. After the live check only `GOOGLE_CHAT_CLIENT_ID` was deleted, with `npx wrangler secret delete`, as agreed with the Flywheel.

| Time (2026-12-29) | What happened |
| --- | --- |
| 03:38:18 | `overdeck-connect` runs version 0a882431-311c-464c-94ef-b8caf7dd84d3, before 27cc6810-ab21-4135-a6da-f4c9e6e245fa. The code is the same |
| 03:38:26 | `health --expect dark`: all four `ok`. The 20 other secret names are still there. Linear, Slack, Jira, the sign-in and the machines answer as before |

The other three `GOOGLE_CHAT_*` values stay at Cloudflare. Setting the client id again switches the app on.
