# Flywheel report — 2026-12-20

Loop stopped by the operator at 21:44 EST. Live build: `d133ff24` (healthy). Main CI green at `d133ff241`; the run on `3afe324d8` (PAN-6943) was still in progress at stop.

## Shipped (merged, deployed, closed)

| Issue | What it fixed |
| --- | --- |
| PAN-6922 | Project Home put parent tickets (epics) in Stalled/Building; they now have a Parent tickets lane with child progress, and the who-cell never names a synthetic session. |
| PAN-6926 | Three CodeRabbit follow-ups on PAN-6922. |
| PAN-6929 | Two CodeRabbit follow-ups on PAN-6926. |
| PAN-6923 | Order books said "start the dashboard" when the real problem was an unconnected tracker; adds add-time warnings. |
| PAN-6924 | Jira Cloud sign-in through one shared Overdeck OAuth app (ships inactive until PAN-6928). |
| PAN-6932 | "Worker exited unexpectedly" on main: a reload test's real teardown SIGTERMed other Vitest workers; adds a sibling-signal guard and an unfinished-files CI report. |
| PAN-6934 | conversation-message-rewind-snapshot tests gave up after a fixed step count. |
| PAN-6935 | Four CodeRabbit follow-ups on PAN-6923 (15 s deadline on `pan orders add`, closed-issue and shared-prefix warnings). |
| PAN-6939 | The turn-count-wait class: fixed the anywhere-integrations helper, audited similar loops, added a lint guard. |
| PAN-6941 | One CodeRabbit follow-up on PAN-6939. |

Also closed on operator approval: PAN-6505 (AI software factory epic, all 27 children done).

## In flight at stop

| Issue | State | Next step |
| --- | --- | --- |
| PAN-6943 | Merged as `3afe324d8`; main CI running. Not deployed, not closed. | Once main CI passes: `pan reload`, then `pan close PAN-6943`. |
| PAN-6945 | Planning. `pan orders item` commits order-book files to a non-Overdeck repo's primary checkout on its default branch. | Agent continues on its own. |
| PAN-6947 | Planning. One CodeRabbit finding on PAN-6943 (`validate.ts` directory-read failures). | Agent continues on its own. |
| PAN-6944 | Operator's conversation `conv-20261221-5178` is writing the PRD. Not started by the Flywheel. | Start with `pan start PAN-6944` once the PRD is pushed. |
| PAN-6698 | Phases 1-3 merged; phase 5 waits for 48 clean webhook-comparison hours (about 21:35 EST 2026-12-21). | Supervised handoff when the window is clean. |

The Flywheel's merge watchers and the PAN-6943 deploy script were stopped with the loop, so nothing merges or deploys on its own from here.

## Waiting on the operator

1. **0.98.0 release.** Built, tagged locally (`c952a0bce`, release clone `~/Projects/release-overdeck`), live-checked. It needs the GitHub Actions Trusted Publisher saved on https://www.npmjs.com/package/@overdeck/timelapse/access, which asks for the security key. `release-098-push.sh` is still waiting (until about 07:45 EST 2026-12-21) for its go file; it does nothing until then.
2. **PAN-6928 (Jira sign-in rollout).** Sign in at developer.atlassian.com and approve a private test app, then the production app, secrets and deploy.
3. **Older backlog.** Choose what runs next; suggested: the security fixes starting with PAN-6255.

## Substrate fixes and lessons this run

- Count-bounded waits on real I/O in tests are a class (PAN-6934, PAN-6939); "Test timed out" or "condition never held" in a file a PR does not touch points there first.
- Find the file behind "Worker exited unexpectedly" by rebuilding the shard: Vitest sorts files by sha1 of `/` + path; the one file missing from the finished list crashed (PAN-6932).
- Two of my own CI waiters sent the same `gh run list` within 30 s; the gh shim refused one each time and the error was hidden, so a deploy waited 15 minutes. One waiter per sha, never two watchers for one issue.
- mawk buffers piped input, so an `awk` dedupe in a Monitor stays silent; use a bash `while read` loop.
- `gh api .../logs` needs `--allow-escape-sequences`.
