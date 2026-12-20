# GitHub state store and reader

The primary dashboard keeps the state of every tracked repository's pull requests in memory. Webhook payloads write it directly, and one reader fills the gaps with conditional REST requests. The goal (PAN-6698) is one GitHub reader per machine instead of one per subsystem.

**Today the store runs in shadow mode.** It fills, and it is compared with today's readers, but nothing is served from it. Readers move to it in phase 5, after 48 hours without an unexplained divergence.

## Mode

`github_reader` in `~/.overdeck/config.yaml`, read once when the dashboard starts. A project's `.pan.yaml` cannot set it.

```yaml
github_reader:
  mode: shadow      # off | shadow | serve
  essential: false  # phase 6; nothing reads it yet
  budgets: warn     # warn | enforce; phase 5; nothing reads it yet
```

| Mode | Store and reader | Pull request waits | CI suites go to |
|---|---|---|---|
| `off` | not started | existing source | not recorded by the store |
| `shadow` (default) | run, and are compared | existing source | a ring only the comparison reads |
| `serve` | run | the store, and the existing source for a PR it has not fully read | the ring that CI waits read |

An unknown value keeps the default. To turn the store off, set `mode: off` and run `pan restart`.

## A derived cache, never authority

- The store holds nothing it cannot read again from GitHub. It is in memory only, and so are its ETags. A restart empties it.
- Every action that gates something still makes its own fresh read: the merge `PUT`, a posted verdict, the Definition-of-Done check, and the UAT batch promote check.
- A peer dashboard runs no store, because it receives no webhooks.

One lookup already uses the store in shadow mode: a PR comment webhook names only a PR number, and the store knows its head branch. The answer only clears that issue's cached PR tab.

## What writes it

| Webhook | Effect |
|---|---|
| `pull_request` | state, draft, title, head, base, author, review request, and `mergeable` when the payload has it |
| `pull_request_review` | asks for a review batch; a single approval never sets the review state, because it may not satisfy the required count |
| `check_run`, `status` | the checks of that commit, kept per commit because they can arrive before the push that makes it a PR's head |
| `check_suite`, `workflow_run`, `push` | the CI suites of the default branch, in the commit ring (`github-wait/commit-ring.ts`) |

Facts with an older `updated_at` than the store holds are dropped, because GitHub does not order deliveries. Checks are judged by the shared rule in `src/lib/ci/checks-rule.ts`. Advisory checks (CodeRabbit) do not count in the store; today's PR listing still counts them, so phase 5 changes that for `--until checks`.

When a PR merges, the store clears `mergeable` of the other open PRs on the same base, and the reader asks again. GitHub sends no event for that. A commit pushed straight to the base does not clear it, so a conflict from such a push is seen only at the PR's next read. The comparison reports it if it lasts.

## The reader

`src/lib/github-state/reader.ts` runs one loop per repository, for the repositories whose PRs the existing listings read. Every request carries an ETag, so an unchanged answer is a 304.

| Read | Webhooks arrive | Relay stopped, or no webhooks |
|---|---|---|
| Open PR list | every 15 min | every 60 s, or every 5 min while no PR is in the interest set |
| `mergeable` of one PR | first sight, and 5, 15 and 45 s after a webhook without it | first sight, and when its list row changed |
| Checks of one PR | first sight, and when running checks send nothing for 10 min | every 60 s while running, else every 10 min |
| Review decisions (one GraphQL query per 100 PRs) | 10 s after a review event, at most every 5 min | after a list change, at most every 5 min |
| CI head (`ci.yml` runs) | every 15 min; within 60 s of a suite not yet matched to a workflow | every 15 min; every 60 s while CI runs |

"Webhooks arrive" means the relay is running and the repository sent a webhook in the last 24 hours.

Only PRs in the **interest set** get the per-PR reads: PRs on an issue branch (`feature/`, `strike/` or `bypass/` plus an issue id), PRs with a `watch_pull_request` watch, and, in `serve` mode, PRs somebody waits on.

**Limits.** Requests go out one at a time. The reader stops at 1,000 requests an hour for each of the App, the `gh` user's REST and the `gh` user's GraphQL limit, with 304s counted. That is the 0.20 share the PRD gives the caller `github-state`. It is a non-essential caller, so a quota pause stops it too. A refusal the reader gets pauses other non-essential callers on the same limit, like any refusal.

A repository with more than 1,000 open PRs is not tracked; the reader looks again after 6 hours.

## The comparison

When a `gh pr list` read of open PRs settles, each row is compared with the store: state, head commit, `mergeable`, review state and checks. Once a minute the read model's CI head and its suites are compared with the shadow ring; a value the store learned later than the read model is skipped, because the store is the newer of the two. Every suite status other than `completed` counts as the same state, `unfinished`, because GitHub calls a waiting suite `queued` and its workflow run `pending`. The comparison reads memory only and makes no GitHub call.

- **Unexplained:** the same two values still disagree after the store's own read interval has passed. Logged as `[github-state] divergence <repo>#<n> <field> listing=<a> store=<b>`.
- **Late:** the store caught up in time. Logged with the delay, and counted.
- **Not compared:** the store had no value yet. Counted by field, so a quiet comparison never reads as agreement.

`~/.overdeck/github-quota/state-shadow.jsonl` holds a heartbeat every 10 minutes and one line per unexplained divergence, for a week. It is a file because the 48 hours span dashboard restarts.

`pan doctor github-quota` prints it under "GitHub state store": the hours observed, the hours since the last unexplained divergence, the newest divergences, the reader's requests per hour, and the webhook events the GitHub App does not send. It says `ready` after 48 clean hours in which something was compared. A gap of more than an hour between heartbeats starts the 48 hours again. `--json` has the same data under `stateStore`.

## Webhook events the App may lack

The store works without these; the reader's REST reads stand in. The doctor names each one that is missing. The dashboard reads the App's events every 30 minutes, so an event you add leaves that list within an hour.

| Event | Without it |
|---|---|
| `workflow_run` | a suite is matched to its workflow by a REST read, within a minute |
| `push` | a new commit on the default branch is seen when its first suite starts |
| `issues` | issue states come from the issue poller |

`workflow_run`, `push` and `issues` are optional events (PAN-6917): **Connect GitHub**'s picker offers them when you first create the App, including with `pan github connect --with workflow_run,push,issues`, but asks for them only if you pick them, and a missing one never raises a Needs-you item. For an App that already exists, add them by hand on the App's **Permissions & events** page. See [GitHub App](../configuration/github-app.mdx).

To move a repository to the "webhooks arrive" column, install the App on it. This is optional.

**A 304 should be free.** GitHub does not charge a 304 on an authorized request against the hourly limit, and the ledger records it at cost 0. If `pan doctor github-quota` shows the App or user REST limit falling faster than the metered calls explain, double the 60-second intervals and record 304s at cost 1.

## Events

The store publishes `github.pr_state_changed` and `github.ci_state_changed` over `/ws/rpc`, in memory only. The read model keeps the open PRs as `githubPrs` (at most 200, newest first). No page reads them yet.

## Code

| Part | File |
|---|---|
| Conditional REST door, `gh` user token | `src/lib/github-quota/github-rest.ts`, `user-token.ts` |
| Store, records, webhook reducers | `src/lib/github-state/store.ts`, `types.ts`, `reducers.ts` |
| Reader, interest set, review batch | `src/lib/github-state/reader.ts`, `interest.ts`, `review-batch.ts` |
| Comparison and its record | `src/lib/github-state/shadow-compare.ts`, `soak-log.ts` |
| Wiring, modes, published events | `src/dashboard/server/services/github-state-service.ts` |
| Waits from the store (`serve`) | `src/dashboard/server/services/github-wait/store-source.ts` |
