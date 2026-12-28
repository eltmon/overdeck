# Jira repairs tried again (WI-1)

Run on 2026-12-28 UTC. Overdeck build `708c75deac2` (branch `feature/pan-7779`, which holds the three repairs), version 0.102.0.

All three repairs hold with a real Jira: [#7728](https://github.com/eltmon/overdeck/issues/7728), [#7729](https://github.com/eltmon/overdeck/issues/7729) and [#7730](https://github.com/eltmon/overdeck/issues/7730).

## The question to the operator

| Question | Asked (UTC) | What it asked |
| --- | --- | --- |
| `od-02c645ca` | 13:43:36 | One question with the clicks in order and four choices. It names neither Rally nor the shared queue. The permissions page, the installation page and the Atlassian sign-in were open in the ticket's browser. |
| `od-b54a9736` | 13:49:34 | The operator did not see the tabs and asked for Google Chrome. The pages were opened there. The question says that a Chrome sign-in does not reach the agent's browser. |
| `od-ffd68a80` | 13:55:29 | The answer said done, but GitHub and the Atlassian tab disagreed. It asks for the missing clicks only. |

## Setup

- Jira Software Data Center 10.3.24 (`atlassian/jira-software:10.3.24`) with `postgres:16`, as the runbook says. Jira accepted the 3-hour test license on the first try.
- Machine F (port 3413). Its `server.js` link and `bin/pan` pointed to a deleted workspace and now point to this build. Its old trigger was removed, and its two Jira delegation files were renamed.
- **Deviation:** no setup page or rule editor was used. The setup forms were posted directly. The two automation rules and the allowlist entry were made with Jira's REST interfaces (`/rest/cb-automation`, `/rest/whitelist`). Jira's own automation sent every delivery; none was sent by hand.
- **Deviation:** the secret part of the first test trigger's URL was printed into the agent's conversation. The trigger was removed at once, and its URL answers 404.
- Five filler issues came first, so the test issues start at ODF-6.

## #7728: a project without a `workspace:` block

| Run | Time (UTC) | Result |
| --- | --- | --- |
| ODF-6, label added | 13:51:20.861 | Work agent start at 13:52:28.867 with no help. **Not a valid test**, see below. |
| ODF-8, label added | 13:54:56.928 | Work agent start at 13:55:59.347 with no help. |
| ODF-8, merge request !4 | 13:57:08.199 | Four files: `NOTES.md` and three under `.pan/`. No file under `.claude/`. |
| ODF-8, `git status --porcelain -uall` | 13:57:17 | No file under `.claude/`. Untracked files under `.overdeck/` and `.pan/review/` only. |

**Why ODF-6 does not count.** The clone's shared `.git/info/exclude` still hid `.claude/`, `.overdeck/` and `.pan/review/`. An agent of the first try (PAN-7673) had added these lines at 02:30 to 02:32. They were removed before ODF-8, so only Overdeck's own `# overdeck:sync` block in the worktree's exclude file hid the synced files.

The untracked files under `.overdeck/` are expected: the dirty-workspace checks allow them (`src/lib/workspace-sync-paths.ts`). They stopped neither the start nor `pan done`.

## #7729: the agent does not start after planning

| Step (ODF-7) | Time (UTC) | Result |
| --- | --- | --- |
| Label added | 13:51:33.856 | Planning started. |
| `stray.txt` created in the workspace | 13:51:43 | Untracked file. |
| Hand-off | 13:52:43.282 | `agent.start_refused_dirty_workspace`, porcelain `?? stray.txt`. |
| Status comment | 13:53:06.634 | "ODF-7: The agent did not start after planning." and "Comment `/overdeck start` to try again. The Overdeck dashboard shows why it did not start." |
| File removed, `/overdeck start` | 13:53:17.218 | `agent-odf-7` ran at 13:53:19.148. |
| Status comment | 13:53:36.752 | Changed to "working". |

The comment text is the one the repair promises. Before the repair Jira kept saying "working" with no agent.

## #7730: the link in the status comment

The status comments of ODF-6, ODF-7 and ODF-8 link to `http://localhost:3413/issues/<issue>`. So do their question comments.

## Cleanup

Checked at 2026-12-28T13:57:31Z:

- `docker ps -a` lists 0 containers named `odf-jira` or `odf-jira-db`. The network `odf-net` is removed. The access token ended with the container.
- 0 processes listen on port 3413. An empty tmux server on the socket `overdeck-fc` was still there and was stopped right after.
- The test trigger is removed. The local license, password and token files are deleted.
- Kept: F's home, `~/Projects/overdeck-factory-check` and the GitLab repository. Merge requests !3 and !4 stay open there.
