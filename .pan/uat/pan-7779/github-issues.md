# GitHub Issues with the real service (WI-2)

Run on 2026-12-28 UTC on the main dashboard, with the private repository `eltmon/overdeck-github-check`.

## The App's permission

| Time | What happened |
| --- | --- |
| 14:04 | The operator allowed the agent to drive their browser. "Issues: read and write" and the "Issue comment" event were saved on the App. |
| 14:04 | The new permission was accepted on the installation, and the test repository was added there. |
| 14:04:49 | `pan github status` lists neither as missing, on the App or on the installation. |

The App keeps the new permission after this run. It applies to every repository the App covers.

## Setup

| Time | What happened |
| --- | --- |
| before registering | SHA-256 of `config.yaml`: `d3030543334b984181a693c881f0af845b7c0cfa92a27c65e1decfe993445bcb`. Of `projects.yaml`: `39d7397ceabd898a87839393f3a7677093f1e5c60f1fba5cd1d6c285eaa39453`. |
| about 14:10 | The clone was registered with prefix `OGC` and three quality gates that run `true`. `integrations.github.repositories` got `eltmon/overdeck-github-check` only. |
| 14:10:40 | `pan doctor`: the delegation row is ok. |

## A new project was refused until a restart

`pan doctor` was ok, but the running dashboard refused the App's events with `Repository not allowed`. The dashboard reads the list of project repositories when it starts. Filed as [#7792](https://github.com/eltmon/overdeck/issues/7792).

| Time | What happened |
| --- | --- |
| 14:11:32 | Mention on the test issue. Refused, no status comment. |
| 14:16:41 | Mention again, before the restart. Refused. |
| 14:30:10 | The Flywheel restarted the dashboard, as the operator chose: version 0.102.0, build `90b93bc2a8cc`. |
| 14:30:14 | Mention again. |

## The run

| Time | What happened |
| --- | --- |
| 14:30:18 | One status comment (id 8153559738): "Overdeck is working on OGC-1: planning." |
| 14:30:19.955 | The planning agent for `OGC-1` started. |
| 14:32:33.279 | The work agent for `OGC-1` started. One planning agent and one work agent ran for the issue, and a review agent after them. |
| 14:35:02 | The question as a comment of its own (id 8153690192), with two numbered choices. |
| 14:35:03 | The status comment was edited in place: "Waiting for an answer to the question below." |
| 14:36:24 | Answer on the issue: `@overdeck-agent 2`. |
| 14:36:32 | The delegation record says `answer_sent` and holds no open question. |
| 14:36:31 | The status comment was edited in place: "answer sent to the agent". |
| 14:37:22, 14:38:54 | The agent's account set the commit status `live-check` on each new head of pull request #2. It stands in for CI. |
| 14:37:31 | The status comment reads "in review" and links pull request #2. |
| 14:40:02 | One "is ready" comment (id 8153826432). Pull request #2 has a review that asked for changes, then an approval. |
| after 14:40 | Pull request #2 holds `NOTES.md` with the word `beta` and three files under `.pan/`. No file under `.claude/`. It was not merged. |

## The stop, on a second issue

| Time | What happened |
| --- | --- |
| 14:41:29 | Mention on the second test issue (#3). |
| 14:41:33 | One status comment (id 8153867550): "planning". |
| 14:41:35.112 | The planning agent for `OGC-3` started. |
| 14:42:18 | `@overdeck-agent stop`. |
| 14:42:23.111 | The planning agent stopped. The status comment was edited in place: "stopped. The workspace and branch are kept." No work agent started. |

## A delivery sent again

| Time | What happened |
| --- | --- |
| 14:44:21 | GitHub was asked to send the delivery of the mention on #3 (14:41:32) again. It answered 202. |
| 14:44:22 | The delivery arrived with the same GUID, marked `redelivery`, and got 200. The dashboard logged `Duplicate issue_comment delivery ... ignored`. |
| 14:45:23 | No second run: no new agent, and the status comment was not edited. |

**Deviation:** the redelivery was asked for with GitHub's REST interface, signed in as the App, not with the **Redeliver** button.

## Notes

- The stopped status comment names no issue and starts with a small letter: "stopped. The workspace and branch are kept."
- The agent wrote the test comments with the operator's own GitHub account.


## Cleanup

| Time | What happened |
| --- | --- |
| about 14:46 | `pan kill OGC-1` and `pan kill OGC-3`. No backlog sequencer agent started for the test project. |
| 14:46:30 | The project was removed with `pan project remove`, and the delegation entry was removed. Both SHA-256 digests equal those saved before registering, and neither file names the test repository. |

Kept: the repository, the clone in `~/Projects/overdeck-github-check` with its two workspaces, pull request #2 (open), issues #1 and #3, and the App's new permission. The running dashboard keeps the repository in its list until its next restart.
