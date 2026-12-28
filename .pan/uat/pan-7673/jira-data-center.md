# Jira Data Center live check (WI-1)

Run on 2026-12-28 UTC (the evening of 2026-12-27 local time). Overdeck build `6cbd4a06a29`, version 0.101.0.

## Setup

- Jira Software Data Center 10.3.24 (`atlassian/jira-software:10.3.24`, build 10030024) in the container `odf-jira` on `127.0.0.1:8095`. Jira accepted Atlassian's published 3-hour test license on the first try.
- **Deviation:** the setup page of this image offers no built-in database, and the image holds no H2 driver. The run used a second container, `odf-jira-db` (`postgres:16`), on the private network `odf-net`.
- Project `ODF` from the Kanban template. Two users: one owns the access token and is on the trigger's list, one is not on the list.
- Machine F (port 3413) had `tracker_keys.jira` and `tracker_keys.jira_base_url` in its own `config.yaml`. `pan doctor` on F: `Jira (http://127.0.0.1:8095)` authenticated. F was restarted after the token was added.
- `pan triggers add odf --jira-project odf --allow me` made the trigger `trg_45dab9104213` at 02:00:41 and printed the two rules.
- **Both automation rules were real.** They were built in Jira's rule editor and sent to `host.docker.internal:3413`. No delivery was sent by hand.

## Run

| Step | Issue | Time (UTC) | Result |
| --- | --- | --- | --- |
| Second user adds the label | ODF-3 | 02:05:24.345 | Status comment `10000` at 02:05:24.984: not on the list of Jira users who may act, nothing ran. Log: `failed not_allowed`. No agent, no workspace. |
| Label starts a run | ODF-1 | 02:05:44.222 | Status comment `10001` at 02:05:44.623. One run: `planning-odf-1`. |
| Status comment is edited in place | ODF-1, ODF-2 | 02:06:23.127 | Same comment id, "starting" became "planning", later "working". |
| `/overdeck stop` | ODF-2 | 02:06:30.636 | Status at 02:06:31.625: "Stopped. The workspace and branch are kept." The planning session was gone; workspace and branch were there. |
| Handoff from planning to work | ODF-1 | 02:06:47.607 | **Refused**, a defect in Overdeck: [#7728](https://github.com/eltmon/overdeck/issues/7728). Jira kept showing "working": [#7729](https://github.com/eltmon/overdeck/issues/7729). |
| `/overdeck start` recovers | ODF-1 | 02:07:49.479 | `agent-odf-1` ran at 02:07:51. Jira status moved to In Progress. |
| `/overdeck <message>` | ODF-1 | 02:07:56.585 | Reached the agent. It was needed because the automatic plan had taken the default "alpha" without a question. |
| Question becomes a comment | ODF-1 | 02:08:09.160 | Comment `10006` at 02:08:23.243, with both options. |
| `/overdeck 2` answers | ODF-1 | 02:08:55.263 | "answer sent to the agent" at 02:08:56.567. The agent wrote `beta`, not the plan's default, so the answer was used. |
| Merge request shows | ODF-1 | 02:09:11.107 | !1 opened and linked on the Jira issue. |
| Status comment names the merge request | ODF-1 | 02:10:23.191 | "in review", with a link to !1. |
| Reviewer approves | ODF-1 | 02:10:40.752 | Approved on GitLab. No "ready to merge" comment: the repository had no CI pipeline, and Overdeck counts only green checks as ready. |
| Merge | ODF-1 | 02:19:34.408 | Merged with `glab mr merge`. |
| "Done" comment | ODF-1 | 02:20:23.304 | Comment `10010`: "ODF-1 is done: #1 was merged." The status comment says "merged". |

## Second run for the "ready to merge" comment

`ODF-5` ran after the test repository got a CI job that always passes.

| Step | Time (UTC) | Result |
| --- | --- | --- |
| Label starts a run | 02:20:05.227 | Status comment `10009` at 02:20:05.698. |
| Handoff from planning to work | 02:20:58 | Put off: the finished reviewer session of ODF-1 was still open. Overdeck retries this by itself for up to two hours. Jira said "working" at 02:21:23 ([#7729](https://github.com/eltmon/overdeck/issues/7729)). |
| `/overdeck start` | 02:21:50.438 | `agent-odf-5` ran two seconds later. |
| Sync with `main` | 02:21:51 | Committed six of Overdeck's own `.claude/` files to the feature branch ([#7728](https://github.com/eltmon/overdeck/issues/7728)). |
| `pan ask` decision | 02:22:22.697 | Jira showed "A decision is waiting in Overdeck." and not the question, as documented. Two decisions were answered with `pan tell` on F. |
| First review | 02:31:49.022 | Blocked because of the six `.claude/` files. The agent removed them. |
| Second review | 02:37:39.666 | Approved; pipeline green. |
| "Ready to merge" comment | 02:41:53.345 | Comment `10013`: "ODF-5 is ready: #2 passed review and checks and is ready to merge." |

!2 stays open in the test repository.

## Names that differ from the user docs

The rule editor of Jira 10.3.24 says **Issue commented** (docs: "Work item commented") and **Webhook body** (docs: "web request body"), has no option to hide the URL, offers only labels that an issue already has, and refuses an address that is not on Jira's allowlist. `configuration/issue-trackers.mdx` now says so.

## Cleanup

Checked at 2026-12-28T02:42:23Z:

- `docker ps -a` lists 0 containers named `odf-jira` or `odf-jira-db`. The network `odf-net` is removed. The access token ended with the container.
- 0 processes listen on port 3413.
- 0 test agents run on the tmux socket `overdeck-fc`.
- Kept for a second run: F's home `~/.overdeck-factory-check`, `~/Projects/overdeck-factory-check` and the private GitLab repository `eltmon/overdeck-factory-check`.
