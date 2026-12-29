# Jira Cloud with the real service (WI-3)

Result: works from the label to the merge. Jira Cloud's own automation rules and the overdeck.ai inbox carried every event; the `curl` fallback was not used. No defect found.

Run on 2026-12-28 UTC on the main dashboard (version 0.102.0, build `90b93bc2a8cc`), with the free site `overdeck-factory-check.atlassian.net` and the private GitLab repository `eltmon/overdeck-factory-check`.

## Sign-in and token

| Time | What happened |
| --- | --- |
| about 14:10 | The free site was created in the operator's browser, which the operator allowed the agent to drive. Atlassian then asked for an emailed code before the API token page, and the agent stopped there. |
| about 19:12 | The operator had signed in to Atlassian in the agent's browser tab. |
| 19:13:10 | The agent made a token there with a one-day expiry. A script moved its value into a download link, and the browser saved it to a private file. The value was never shown. |

## Setup

| Time | What happened |
| --- | --- |
| about 19:14 | Project `ODC` was created through Jira's REST interface. The three keys (`tracker_keys.jira`, `jira_email`, `jira_base_url`) went into `config.yaml` with a script that prints no value. |
| about 19:14 | Project `odc` was registered (tracker `jira`, prefix `ODC`, quality gates that run `true`). `pan doctor`: Jira authenticated. |
| about 19:15 | `pan triggers add odc --jira-project odc --allow me --inbox`. Trigger `trg_a63267918b18`, with an overdeck.ai inbox. |
| about 19:16 | Both automation rules were created and enabled. |

**Deviation:** the two rules were made with Jira's automation REST interface, not in the rule editor. The URL stayed in a private file.

**Deviation:** the label rule's condition compares `{{issue.labels}}` with "contains `overdeck`", not the editor's "Labels contains overdeck" field condition.

## The run

| Time | What happened |
| --- | --- |
| 19:17:25.331 | Label `overdeck` added to `ODC-1`. |
| 19:17:29.063 | One status comment (id 10000): "Overdeck is working on ODC-1: planning." Jira's own rule sent the event. |
| 19:17:30.074 | The planning agent for `ODC-1` started. |
| 19:21:45.895 | The work agent for `ODC-1` started. |
| 19:22:07 | The question as a comment of its own (id 10001), with two numbered choices. The status comment was edited in place: "Waiting for an answer to the question below." |
| 19:22:34 | Answer on the issue: `/overdeck 2` (comment id 10002). Jira's own rule sent the event. |
| 19:23:00 | The agent's own completion note appeared on the issue (id 10003). |
| 19:23:36 | The status comment reads "in review" and links merge request !5. |
| 19:24:37 | One "is ready" comment (id 10006). The status comment reads "ready to merge". |
| 19:25:22 | Merge request !5: pipeline green, mergeable. It holds `NOTES.md` and three files under `.pan/`, none under `.claude/`. |
| 19:25:24 | Merged with `glab mr merge`. |

## The stop, on a second issue

| Time | What happened |
| --- | --- |
| 19:23:38.384 | Label `overdeck` added to `ODC-2`. |
| 19:23:41 | One status comment (id 10004): "planning". |
| 19:23:42.286 | The planning agent for `ODC-2` started. |
| 19:24:22 | `/overdeck stop` (comment id 10005). |
| 19:24:26.685 | The planning agent stopped. The status comment was edited in place: "ODC-2: Stopped. The workspace and branch are kept." No work agent started. |

No separate "done" comment followed the merge, and none is expected: Overdeck posts one result comment per run, and `ODC-1` already had "is ready". The status comment read "merged" at 19:26:36. The runbook and the user docs promised both comments; both are corrected.

Jira's own status of `ODC-1` stayed "In Progress": the new project's workflow has no "In Review" status, and Overdeck logs that and goes on.

## Names that Jira Cloud displayed

Read on the two rules in Jira's screen: rules are called **flows** and the project is a **space**. Triggers **Field value changed** (fields to monitor: Labels) and **Work item commented**; both conditions **Compare two values**; action **Send web request** with **Web request URL**, **HTTP method** and **Web request body: Custom data**. The editor's pick lists were not opened.

## Cleanup

| Time | What happened |
| --- | --- |
| about 19:47 | The `ODC` agents were stopped. |
| 19:47:07 | The trigger was deleted through the dashboard, which also deletes its inbox. The old inbox URL then answered 404. |
| about 19:48 | Both rules were disabled and deleted; the site lists none. |
| 19:48:08 | The three keys were removed. `config.yaml` has the SHA-256 digest it had before the test. |
| 19:48:09 | Project `odc` was removed. `projects.yaml` has the SHA-256 digest it had before the test. |
| about 19:50 | Atlassian asked for a new emailed code before the token page. The agent browser was then signed out of Atlassian; its profile page redirects to the login page. |
| before 20:00 | The operator revoked the token `overdeck-check` in their own browser and answered "Revoked". |
| 20:00:04 | A call with the token answered 401. |
| 20:00:12 | The token file was removed. The trigger output file, which held the inbox URL, had been removed at about 19:51. |

The agent browser had no Atlassian or GitHub session before this test and has none after it. The operator's own browser was signed in to both before the test and was left as it was.

The site, project `ODC`, its two test work items and the merged merge request remain.
