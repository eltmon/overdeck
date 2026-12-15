# PAN-6150 E-AC-1, IC-1, IC-2, IC-4 (WI-8)

Install: active since `2026-12-14T15:30:34.913Z`, workspace `2bc0f8d3-1ba0-4fc1-9c2b-eaedba3fcdd2`, target machine `c8d3da11-9f95-4967-b36f-a19579df6cf0`. Issue `LLC-1` (`d51e6f4e-567d-4e1d-81c1-0d6efbf0705f`) "Append a word to README.md", created `2026-12-14T15:31:12.524Z`. Delegation and comments were made with the test workspace's personal API key through Linear's GraphQL API (`issueUpdate` `delegateId` = the app user `95fa3a83-ab5f-42e5-ae76-5cc2095c46b3`).

| Criterion | Status | Evidence |
| --- | --- | --- |
| IC-4: does `pan start` need the machine's personal Linear key? | **answered: yes**; filed [#6569](https://github.com/eltmon/overdeck/issues/6569) | Run 1 below |
| E-AC-1: delegation starts the agent on the target; first activity within 10 s | **passed** | Run 1: 1033 ms; run 2: 897 ms; `planning-llc-1` running |
| IC-1: `issue(id:)` returns `delegate` | **passed** | probe: query ok, `delegateNull false` |
| IC-2: `[CandidateRepository!]!` accepted | **passed** | probe: query ok, no GraphQL error, 0 suggestions; control below |

## Run 1: delegation with no key for this workspace (IC-4)

The test machine had no `tracker_keys.linear`. It still had a fallback key: `~/.overdeck.env` `LINEAR_API_KEY` is read from the home directory, not `OVERDECK_HOME`, and belongs to another workspace (finding recorded in #6569).

Delegated `2026-12-14T15:31:16.569Z`. Session `69087228-5778-4d5b-98e6-d2e63dcb8ada`, created `15:31:16.703Z`, final status `error`:

| Activity | Type | createdAt | Text (Overdeck's fixed text) |
| --- | --- | --- | --- |
| `395771e0-63cf-4c1f-807b-157303938ec2` | prompt | 15:31:16.703Z | (the user's delegation) |
| `5e1b0b5d-960f-4598-b98c-e5022c4dbe84` | thought | 15:31:17.736Z | "Sent to `<machine>`." |
| `69c9ac0d-7208-4ad9-b7f4-fc46dfe3abda` | thought | 15:31:18.190Z | "Starting LLC-1 in Linear live check." |
| `ed308c30-44a5-444d-a1d5-adf8076234e1` | error | 15:31:22.108Z | "Overdeck could not start LLC-1. Open the Overdeck dashboard on this machine for details, then delegate the issue again." |

First agent activity: **1033 ms** after the session's `createdAt`. Test machine log: `[linear-agent] <delivery> started`, then `launch_failed`. The detached `pan start LLC-1 --plan auto` exited 1 with `Tracker API error (linear): Entity not found: Issue - Could not find referenced Issue.`

**IC-4 answer:** yes. The app token carries the activities, but `pan start` reads the issue with the machine's own personal Linear key, so the target machine needs a key for the delegating workspace.

## Adding the test key

The test workspace's personal API key was written to `tracker_keys.linear` in `/tmp/odk-lc/config.yaml` (mode 0600) by a `node` script that prints nothing, from the 0600 key file.

- Deviation: the key came from Linear's copy button through the desktop clipboard into the 0600 file (never printed), not from a `request_secret` named `LINEAR_TEST_WORKSPACE_KEY`. The operator asked the agent to do this step itself.

## Retrying: redelegation does not work, a mention does

- Redelegating `LLC-1` (delegate removed and set again at `15:31:55.027Z`, and again after a gap at `15:34:04.800Z`) opened **no** new session and sent no webhook. Linear keeps one agent session per issue for the app, even after it ended in `error`. The error text's advice "delegate the issue again" therefore does nothing; filed [#6570](https://github.com/eltmon/overdeck/issues/6570).
- Deviation: E-AC-1 run 2 used the retry path that works, a comment mentioning the app on the still-delegated issue (`@overdeck please start this issue`, comment `b494d94e-0ecd-44c2-ad9c-ebd4d5d47c19`, `15:34:20.295Z`). Overdeck handled it as a delegated start.

## Run 2: start with the test key (E-AC-1)

Session `7bc20932-c010-4593-9171-af3602214b03`, created `2026-12-14T15:34:20.658Z`:

| Activity | Type | createdAt | Text |
| --- | --- | --- | --- |
| `17b85957-9fa0-4161-ac37-3b12b08d8a99` | prompt | 15:34:20.658Z | (the user's comment) |
| `4a6f6f6c-9db8-423e-b315-5c1795306d03` | thought | 15:34:21.555Z | "Sent to `<machine>`." |
| `d5737d82-02ca-48ce-8fc3-e464c75acee9` | thought | 15:34:22.123Z | "Starting LLC-1 in Linear live check." |
| `55a344f8-3415-4860-a1e7-8785659e208c` | action | 15:34:35.746Z | (plan progress) |

First agent activity: **897 ms** (bound 10000 ms). `pan start LLC-1 --plan auto` exited 0: "Auto-planning session started for LLC-1 (planning-llc-1)". `~/.overdeck-linear-check/lc pan status` lists `planning-llc-1`, Issue `LLC-1`, Status `running`, Role `plan`.

Measured with `node scripts/anywhere/linear-live-check.mjs timeline <session> --key-file <test key file>`. The tool first counted the user's own `prompt` activity (0 ms); it now measures to the first non-prompt activity, which is what E-AC-1 bounds.

## IC-1 and IC-2 probe

`node scripts/anywhere/linear-live-check.mjs probe LLC-1 --key-file <test key file>` (exit 0):

```
ok   ic1-issue-delegate delegateNull false
ok   ic2-repository-suggestions suggestions 0
```

Control: the same suggestions query declared with the old type `[CandidateRepositoryInput!]!` answers the GraphQL error `Unknown type "CandidateRepositoryInput". Did you mean "CandidateRepository"?`, which confirms the IC-2 fix.
