# PAN-6604: live check of the Slack app (AC-1 to AC-6)

Run on 2026-12-29 (UTC) with the real Slack (workspace `Overdeck`, app `A0D0HGG72BD`), the deployed connect Worker (`08053f30-84e6-4eb1-835e-1d088225b04e`) and a test machine built from `aea3269edb6`. No row comes from a fixture. Times such as `1798503858.488909` are Slack message times. `app.md` has the registration, `test-machine.md` the machine, `facts.md` the open facts.

| Check | Status | UTC | Evidence |
| --- | --- | --- | --- |
| Install | passed | 00:20:26 | Worker: `slack-callback` and `slack-install` `installed`. `pan integrations list`: `active`, this machine, delegation on. Two of three tries failed before Slack: overdeck.ai answered 502 "GitHub sign-in failed" ([#7872](https://github.com/eltmon/overdeck/issues/7872)) |
| AC-1 mention starts work | passed | 00:24:18 | Mention `1798503858.488909`, first post `1798503859.074509`: **0.6 s, the 3-second target is met**. Planning, work and review ran. Pull request line `1798504000.182269`, 142 s after the mention. Merged by the operator at 00:40:12, merged line `1798504949.355009`, 137 s later. Wrong extra line "Your message did not arrive." ([#7877](https://github.com/eltmon/overdeck/issues/7877)) |
| Question | passed | 00:27:20 | Direct message `1798504040.324669` with two buttons. The click reached the agent, the message became "SLK-1: answered.", the thread got one line without the question (`1798504040.423319`) |
| AC-2 questions | passed | 00:25:14 | `slk-main`: question `1798503928.573259`, answer `1798503939.994069` in the thread. `slk-open`: `1798503914.194509`, then "Which project is this about?" (`1798503914.782499`); the click was `forwarded` and the answer `1798504000.072939` came in the same thread |
| AC-3 permission | failed | 00:35:20 | In a conversation it works: direct message `1798504520.339199` with **Allow** and **Deny**, **Allow** ran the command once, the message became "Your conversation: allowed.". Failed: the message showed leftover screen text next to the command ([#7876](https://github.com/eltmon/overdeck/issues/7876)), and the prompt of an issue agent was never sent ([#7875](https://github.com/eltmon/overdeck/issues/7875)) |
| AC-4 machine offline | passed | 00:39:00 | Mention `1798504740.497959` with the server off: Worker `held`, "Queued: … is offline." (`1798504741.037639`). Server on at 00:39:16; SLK-2 started once (one `work_spawn_process_spawned`) and got its pull request |
| AC-5 stranger | pending | | The operator decided to finish without the second person (`od-a2226820`), so nobody has seen what a stranger sees. [PAN-7675](https://github.com/eltmon/overdeck/issues/7675) repeats this check together with AC-3. A signed mention with an unknown user id at 00:22:20 was `refused`: no agent, no conversation |
| AC-6 security | passed | 00:39:23, 02:53:04 | `health` exit 0: bad signatures 401 on both webhooks, stale event 401. `replay` of the AC-1 mention: `duplicate`, no new post. `scan` with the marker word over the Worker log (1.2 MB, 11 real mentions and clicks), `server.log` and the evidence: exit 0 |

## Deviations from the plan

- **AC-3 was not triggered from Slack.** Slack text reaches a conversation marked as data that cannot order a command, so the conversation refused `run the command in ask.md exactly`. That is the intended protection. The command came from the test machine (`pan tell`) while a Slack question was open.
- **The first mention of SLK-1 failed** (00:22:49, "SLK-1 did not start."), because the test server ran without the user's session bus and `systemd-run` needs it. The start script sets it now.
- **Five messages were scrambled** by the script that typed them: the first try of AC-3, the mention inside the AC-1 thread, the question about bytes, the long question of AC-3 and the first try of AC-4. The script now sends only an exact match. No passed row rests on their text. Their times are in `facts.md`, and the mention inside the thread shows the two events.

## Clean-up (02:52 to 02:54)

| What | State |
| --- | --- |
| Installation in the workspace `Overdeck` | removed at 02:52:52 with Slack's own **Remove App**; gone from Overdeck's list by 02:52:56 |
| Test machine | signed out, server and tmux socket stopped, nothing listens on 3431 |
| Its entry on overdeck.ai (`1fac8acc-…`) | gone from `pan machines directory` by 02:59:06. It had to be removed on the account page, because the machine was signed out first and only a machine itself can run `forget` |
| Signing secret, bot token and Worker log files | deleted |
| Main dashboard | `integrations` absent, 24 projects, same hash as in the preflight (`0ad9312e…`), no `slkcheck` |
| Kept | the Slack app with its settings (17 of 17 equal to the file), the workspace with its channels and messages, the three `SLACK_*` secrets of the connect Worker, the test repository and its issues, the test home `~/.odk-slack` |
