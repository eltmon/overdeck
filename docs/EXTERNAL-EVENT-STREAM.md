# External Event Stream

**Overdeck's public event feed for third-party integrations.**

> **Status: implemented.** The `/events/stream` SSE endpoint is live at `GET /events/stream`. See `src/dashboard/server/routes/events.ts` for the implementation.

---

## Why This Exists

Overdeck's dashboard consumes a rich internal event stream: agent lifecycle, workspace transitions, activity log entries, specialist pipeline state, dashboard restarts, and more. The internal transport is **Effect RPC over WebSocket** at `/ws/rpc` — beautifully typed for the dashboard, but a hard dependency for any external process that wants to react to what pan is doing (a TTS daemon, a desk lamp, a phone notification bridge, a Prometheus exporter, a Slack forwarder).

External integrations need something simpler: a plain stream of JSON events that any language can consume with two lines of code. This doc defines that surface.

## Design Goals

1. **Language-agnostic** — any tool that can read HTTP (curl, Python, Node, Bash) can subscribe.
2. **Append-only, resumable** — events have monotonic `sequence` numbers; consumers can resume after disconnects.
3. **Filterable** — subscribers declare what they care about to avoid parsing the whole firehose.
4. **Local-only by default** — no network exposure without explicit opt-in.
5. **Stable contract** — the event shapes external tools depend on are promoted to a documented public catalog and versioned.
6. **Zero new storage** — reads directly from the existing SQLite event store; adds no new persistence or background workers.

## Transport: Server-Sent Events

The external stream is exposed as **SSE at `GET /events/stream`**.

SSE is the right fit because:

- It is one-way (server → client), matching an append-only log.
- It is plain HTTP, so firewalls, reverse proxies, and simple clients all work without special handling.
- The `EventSource` standard defines `Last-Event-ID` for resume, which maps perfectly onto our sequence numbers.
- The dashboard server already uses SSE for other streaming responses (`src/dashboard/server/routes/issues.ts:670`, `src/dashboard/server/routes/specialists.ts:1594`), so no new patterns are introduced.

A raw WebSocket endpoint was considered and rejected — it offers bidirectionality we do not need, and costs us EventSource's built-in auto-reconnect and resume semantics.

## Endpoint

```
GET /events/stream
```

### Query Parameters

| Param     | Type     | Description |
|-----------|----------|-------------|
| `types`   | CSV      | Comma-separated list of event types to include. Omit for all types. Example: `types=activity.entry,agent.output_received` |
| `sources` | CSV      | Filter `activity.entry` events by `payload.source`. Example: `sources=merge-agent,cloister` |
| `issueId` | string   | Filter to events whose payload carries this `issueId`. Example: `issueId=PAN-537` |
| `since`   | integer  | Replay events from this sequence number onward before tailing live. Equivalent to sending `Last-Event-ID`. |

Filters are AND-combined. Unknown query params are ignored.

### Headers

| Header              | Direction | Purpose |
|---------------------|-----------|---------|
| `Last-Event-ID`     | request   | Standard SSE resume — server replays from `<id>+1`. Overrides `?since=`. |
| `Authorization`     | request   | Optional `Bearer <token>` when `OVERDECK_EVENTS_TOKEN` is set. |
| `Content-Type`      | response  | `text/event-stream` |
| `Cache-Control`     | response  | `no-cache` |
| `Connection`        | response  | `keep-alive` |

### Frame Format

Each event is emitted as a standard SSE frame:

```
event: activity.entry
id: 18423
data: {"type":"activity.entry","sequence":18423,"timestamp":"2026-04-12T14:22:08.103Z","payload":{"id":"01HX...","source":"merge-agent","level":"success","message":"PAN-537 merged","issueId":"PAN-537"}}

```

- `event:` — the Overdeck event type (e.g. `activity.entry`). Consumers that only care about one type can use `eventSource.addEventListener('activity.entry', ...)`.
- `id:` — the SQLite sequence number. `EventSource` stores the latest and replays it as `Last-Event-ID` on reconnect automatically.
- `data:` — a single-line JSON object matching the `DomainEvent` schema in `@overdeck/contracts` (see `packages/contracts/src/events.ts`).

On initial connect, the server sends a keepalive comment every 15 s (`:\n\n`) so idle proxies do not close the connection.

## Authentication & Network Exposure

- **Remote callers need a credential.** The server binds `0.0.0.0`, and the remote request gate (`src/dashboard/server/remote-request-gate.ts`) answers `401` to any caller that is not on this machine and carries no credential. See [DASHBOARD-AUTH.md](DASHBOARD-AUTH.md).
- **Scoped access token (PAN-2351):** a `read:events` token from `pan token create <name> --scopes read:events` works as `Authorization: Bearer odk_…`, from any host. It reaches `GET /events/stream` and `GET /events/version` and nothing else, and `pan token revoke <id>` ends an open stream at once.
- **Optional shared bearer token:** set `OVERDECK_EVENTS_TOKEN=<secret>` in `~/.overdeck.env`. When set, the endpoint requires `Authorization: Bearer <secret>` or a `read:events` access token. When unset, any local process can subscribe.
- **Isolated agents are refused (PAN-7023):** a request the dashboard knows comes from an [isolated agent](AGENT-ISOLATION.md) gets 403 whatever bearer it presents, the shared token included.
- **No per-event ACLs.** Subscribers receive the full public event catalog. If you need to hide sensitive fields, redact at the emission site, not here.

Rationale: the primary use case is local sidecars on the same machine as pan. A cross-host consumer should hold a `read:events` access token rather than a paired device or the shared `OVERDECK_EVENTS_TOKEN`, so revoking it touches nothing else.

## Public Event Catalog

External subscribers may only depend on events in the **public catalog**. Events outside this list exist and will be streamed, but may change shape without notice.

| Type                             | Purpose                                      | Replayable | Payload highlights |
|----------------------------------|----------------------------------------------|------------|--------------------|
| `activity.entry`                 | Human-readable activity log line             | yes        | `source`, `level`, `message`, `audience?` (`feed`, `timeline` or `diagnostic`; PAN-6732), `details?`, `issueId?` |
| `activity.updated`               | Legacy aggregate activity event              | yes        | `events[]` (deprecated — prefer `activity.entry`) |
| `agent.started`                  | Agent lifecycle: started                     | yes        | `agentId`, `issueId` |
| `agent.stopped`                  | Agent lifecycle: stopped                     | yes        | `agentId`, `reason` |
| `agent.output_received`          | Agent stdout lines                           | **no — live only** | `agentId`, `lines[]` |
| `workspace.created`              | Workspace provisioned                        | `issueId`, `path` |
| `workspace.destroyed`            | Workspace torn down                          | `issueId` |
| `issue.status_changed`           | Tracker status transition                    | `issueId`, `from`, `to` |
| `project.ci_suite_observed`      | Verified GitHub Actions suite update for the current CI head (the newest push run of the CI workflow, PAN-4618) (emitted by the `check_suite` webhook handler) | yes | `projectKey`, `repo`, `branch`, `headSha`, `suiteId`, `status`, `conclusion`, `htmlUrl?`, `observedAt`, `authoritativeHead?` |
| `project.ci_head_observed`       | Complete projection for the verified current CI head (the newest push run of the CI workflow, PAN-4618): read from REST, or restored from the kept file after a restart, then with the `observedAt` of the read it came from (PAN-7437) | yes | `projectKey`, `repo`, `branch`, `headSha`, `suites`, `observedAt` |
| `dashboard.lifecycle_started`    | A planned restart is about to stop the dashboard; sent before the stop, with no `id:` (PAN-8411) | **no — live only** | `reason`, `trigger` |
| `dashboard.lifecycle_completed`  | Dashboard restart finished                   | `reason`, `durationMs` |
| `dashboard.lifecycle_failed`     | Dashboard restart failed                     | `reason`, `error` |

Canonical schemas live in `packages/contracts/src/events.ts`. The catalog above is promoted from that file; promotions require a PR that also updates this doc and adds a row to the table.

### Stability policy

- **Additive changes** (new optional fields, new event types) may happen in any minor release.
- **Breaking changes** (field removal, type rename, required-field changes) require a major bump of the external-stream protocol version, exposed via `GET /events/version`.
- Events not in the catalog are **unstable** — consume at your own risk.

## Retention & Replay

- The event store retains events for **7 days** (`src/dashboard/server/event-store.ts`). Replay via `?since=` or `Last-Event-ID` only works within that window. Older sequence numbers receive a `410 Gone`.
- **`agent.output_received` is live-only.** It is streamed in real time to connected clients, but it is **not persisted** and will **not** appear in `?since=` or `Last-Event-ID` replay. Consumers that need recent terminal output should read `GET /api/agents/:id/output?lines=N`, which reads the pane on either terminal backend (#4097).
- **`needs_you.changed` is in-memory only** (outside the public catalog, PAN-7177). Only a page that subscribes with `needsYou: true` gets it. It carries only a `revision`; the dashboard then reads `GET /api/needs-you/feeds?revision=N`.
- **`restart_gate.changed` and `project.deploy_changed` are in-memory only** (outside the public catalog). Each carries a complete runtime-plane projection, the restart gate and the in-flight `pan reload` per project key (PAN-3751). The server re-derives it after every boot, so it is never persisted or replayed. Dashboard clients get it in the snapshot (`restartGate`, `deployByProjectKey`) and then from live events.
- Consumers that need longer retention must persist their own state.
- On reconnect with `Last-Event-ID`, the server replays any missed events (up to the retention window) before resuming the live tail, so at-least-once delivery is guaranteed across transient disconnects for replayable event types.
- No deduplication is performed — if a sidecar crashes mid-event, it may receive the same event twice on reconnect. Consumers should be idempotent or track the last `sequence` they processed.
- **Replay is capped at 1000 events per connection.** If a consumer's gap exceeds the cap, the server skips the oldest events and emits an SSE comment like `: replay truncated, skipped N events` before tailing. The cap exists because `since=0` against a multi-day store would otherwise OOM the dashboard. Bulk historical export should use a pagination API (not yet implemented), not live SSE replay.

## Backpressure

- The server buffers outbound frames in-memory per subscriber. If a consumer cannot keep up, the connection is closed with a `slow-consumer` error frame — the consumer should reconnect with `Last-Event-ID` and either increase its processing rate or tighten its filters.
- No rate limiting is applied to well-behaved consumers. A consumer that rapidly reconnects in a loop will be subject to the dashboard server's existing connection limits.

## Webhooks drive PR freshness (PAN-5224)

The GitHub App webhooks that reach `POST /api/webhooks/github` (`pull_request`, `pull_request_review`, `check_suite`, `check_run` created / failing completed, `status`) invalidate that repo's PR listing and membership PR snapshot through a 6 s per-repo coalescer and refresh the named issues' derived state. PAN-5701: GitHub signatures carry no timestamp, and `X-GitHub-Delivery` and `X-GitHub-Event` are unsigned. So the route does not dispatch a signed body whose newest own timestamp (`check_run.completed_at`, `pull_request.updated_at` and similar) is more than 24 hours old (`src/lib/webhook-freshness.ts`); polling covers anything that skips. It also answers a signed body it already dispatched in the last 25 hours with `200` `{ duplicate: true }`, and a copy that arrives mid-dispatch with `503` and `Retry-After: 60` (`src/lib/signed-delivery-replay.ts`, `webhook-replays-github.jsonl`, at most 20,000 bodies). The key is recorded only when the dispatch finishes, so a reload mid-dispatch or a failed dispatch leaves a redelivery free to run. A handler that catches its own error counts as finished. The `issues` and `issue_comment` cases take the ticket in the payload into the issue list at once (`takeOverTicket`, PAN-7574), and a replay still changes nothing. The ticket carries a signed `issue.updated_at`, so an old body is refused after 24 hours. The same body is a duplicate for 25 hours, also under another event name, because the key is the body. And `withEventTicket` (`github-issue-changes.ts`) does not take over a ticket that is not newer than the known one. What stays: a signed body without a ticket and without times, sent as `issues`, causes one early look at GitHub; that is the whole effect. Polling is the fallback: 5 minutes (open PRs) / 15 minutes (no open PRs, closed PRs) while the Webhook relay health row is `running`, and 30 seconds / 5 minutes otherwise; a listing with an `UNKNOWN` mergeable row stays at 30 seconds regardless of webhook health. Repos without the GitHub App installed get no webhooks, so their PR state can lag up to the fallback TTL: up to 15 minutes for a repo with no open PR, 5 minutes once it has one (PRs opened through `pan done` are an exception — the review door invalidates the listing directly). Pipeline membership re-gathers on `pull_request` open/close/reopen, closed-out, the review door, `merge.completed` and tracker state/label changes, with a 30-minute fallback for a GitHub-tracked project that gets a turn in each round (5 minutes for other trackers). A quiet project has a turn only when its check is due, so up to 6 hours can pass (`isPaceDue` in `details-plan.ts`).

**Accepted repositories (PAN-7792):** the route accepts the webhooks of every `GITHUB_REPOS` entry and every `github_repo` in `projects.yaml`, with or without `issue_prefix`, Jira or not, and without a GitHub token. It reads `projects.yaml` at the time of use, so a new project counts within about 2 seconds, without a restart. Any other repository is refused with 403 `Repository not allowed`, except the polyrepo member repos below. `pan doctor` checks this by sending the running dashboard a signed test delivery that is stale on purpose, so it is not dispatched, counted or recorded; it leaves `Stale ping delivery`, or `Repository not allowed`, in `dashboard.log`.

**Two repositories, two roles (PAN-8020):** a project with `issues_repo` has its tickets there and its code in `github_repo`. `webhookRepositoryRole` (`src/dashboard/server/services/tracker-config.ts`) says which of the two a repository is; one repository can be both. `issues`, and an `issue_comment` on an issue, count only from a tickets repository. Every other event, and an `issue_comment` on a pull request, counts only from a code repository. An event of the wrong role is answered 200 with `ignored` and the reason, before the state store sees it: a 403 would show as a failed delivery at GitHub each time. A repository of no project still gets the 403.

**Polyrepo member repos (PAN-6816):** a polyrepo project's listings are cached per member checkout, never at its wrapper root. A webhook therefore drops the listing of the member whose `origin` is the sending repository (`polyrepoMemberPathsForRepo` in `src/lib/overdeck/github-listing-repos.ts`), and only that one, so one member's CI events do not make every other member's listing re-read. The config names no member's GitHub repository except through the project's single `github_repo`. The route admits a member repo it does not name for `pull_request`, `pull_request_review`, `check_suite`, `check_run` and `status` only, and those events only refresh the member's listing and the issue's derived state. They start no review, relay no CI feedback and run no post-merge lifecycle, because one member's merge does not mean the issue merged. Every other event from such a repo is still refused with 403. The review door, an APPROVED verdict and `merge.completed` name an issue, not a repository, so they drop every GitHub member's listing.

**Per-event cost (PAN-5261):** `pull_request` events invalidate the open listing, the closed listing and the membership PR snapshot; review, check-suite, check-run and status events invalidate only the open listing. A `check_run` or `status` event that names no PR and no issue branch is ignored. The open listing reads 30 rows (1 GraphQL point) and re-reads 100 when 30 come back; an `UNKNOWN` mergeable row keeps the 30-second cadence only on an issue branch. The tracker-change membership trigger diffs raw tracker rows, never the projected (derived-state-augmented) view. The dashboard reuses GraphQL issue-state answers for up to 30 minutes and drops an answer as soon as the tracker poll shows that issue changed.

**Issues known to be closed (PAN-7251):** the pipeline gather asks GitHub for the state of each issue that has a branch and is not in the list of open issues. A number that GitHub named closed is kept in `cache.db` (`src/lib/known-closed-issues.ts`) and, after a restart too, not asked about again. That holds only while the list of the same gather lacks the number and is proven complete (next paragraph), or rests on a proven one plus the changes since (`restsOnProven`, PAN-7621). A list that was cut off proves nothing, and all are asked. An issue that GitHub never named closed is always asked about, and a change the tracker reports drops the number. Every issue in an answer about the lists is taken over here, so an issue that just closed is not asked for by number (PAN-7442). A number that GitHub answers with `NOT_FOUND` is no issue; it is kept the same way until an answer names an issue that has it. A number without a state for any other reason is asked for again after the next change. This is for showing and ordering issues; whatever deletes, archives or closes asks the tracker for its one issue and never reads it.

**The issue lists of the gather (PAN-7251, PAN-7442):** the gather needs every open issue with its labels, and the open and closed ones with a phase label. `src/lib/open-issue-list.ts` keeps one list per repository in `cache.db`, with the time of the newest issue change it was read at (the mark, from the pulse).

- While the mark stays, nothing is asked, also after a restart. Else one GraphQL question (`src/lib/pipeline-membership-question.ts`) asks for the issues that changed since, five minutes earlier for a local clock that is ahead, together with GitHub's open count. It covers the registered repositories that changed, those of quiet projects only while the request has room (`src/lib/pipeline-membership-batch.ts`, PAN-7681), follows all pages, and is an error rather than a short list.
- An answer is used only for the mark it was asked under. When its newest issue is older than the mark, GitHub answered from a copy that lags: it is asked once more after 2 seconds, and then the repository is unknown.
- When the count differs, the list is used but not kept, and the next gather asks again. All open issues are read only when the count still differs in a question 60 seconds or more later, as after a deleted or moved issue.
- A renamed label changes no issue, so all issues with a pipeline label are asked for once a day, never in the first 10 minutes of the process.
- All open issues are read when there is no kept list, and when more than 100 issues changed and that is more than are open. What changed while the pages were read is asked for afterwards.

The CLI and the Deacon set no store. The issue service's own list is not used here: it asks for a change of the first page only, so an issue that is closed further back stays in it.

**Waits (PAN-6698):** `GET /api/github/pull-requests/:owner/:repo/:number/wait` and `GET /api/github/ci/:owner/:repo/wait` block for at most 50 seconds and wake on the same webhooks, so `pan pr wait`, `pan ci wait`, `wait_pull_request` and `wait_ci` never poll GitHub. The watches of `watch_pull_request` listen to the same signal: a second after a change, `pull-request-watch-looks.ts` compares all of them with the local state (PAN-7624). A PR wait re-reads the listing after a webhook invalidated it. A CI wait reads a ring of the newest commits per default branch (`src/dashboard/server/services/github-wait/commit-ring.ts`), written from each `check_suite` and `check_run` payload before the CI-head filter, so a commit that is no longer the head still reports its own result. A `check_suite` payload names no workflow, and a push to `main` starts several suites, so a suite counts as CI only after one read of the `ci.yml` runs has matched its id. A webhook for a suite no read has placed yet makes that read due at once (spaced 10 seconds), so `mainCi` follows a finished run. Otherwise the read repeats, only while something asks, at most every 60 seconds without webhooks; with them, as a repair, every 10 minutes while a wait is held and every 15 minutes when none is. A failed read is retried after 60 seconds. The ring and the waits live in memory in the primary dashboard; after a restart the ring is empty, which reads as pending. A peer dashboard answers 503. This state is a derived cache: merges, verdicts and Definition-of-Done checks still read GitHub themselves. `GET /api/github/ci/:owner/:repo` also lists `greenCommits`, the ring's commits whose CI passed, newest first; `pan reload --green` picks its target from it after checking each against `origin/main` (PAN-7036).

**State store (PAN-6698, PAN-7396):** every accepted webhook, `workflow_run` and `push` included, also goes to the GitHub state store before its other handling. The store serves the waits above for every tracked repository, and a pulse repairs what webhooks missed. Each repository has its own pace, from 1 minute to 6 hours ([GITHUB-STATE.md](GITHUB-STATE.md#the-check-plan-pan-7680), "The check plan"). The polling intervals in this section, for listings and CI, apply when the store does not run (`github_reader.mode: off`). See [GITHUB-STATE.md](GITHUB-STATE.md).

**Log (PAN-6889):** the route counts accepted deliveries and writes at most one line a minute to `dashboard.log`, by repository and event: `[webhook] 42 events in 60s: eltmon/overdeck check_run=38, check_suite=4`. A `; ` separates repositories. There is no timer: a minute is written when the next accepted delivery arrives, so a quiet dashboard writes nothing and the last minute before a stop is not written. Refused signatures, disallowed repositories, stale and duplicate deliveries are not counted. Each still writes its own line at once, and so does a failed dispatch (`[webhook] Dispatch failed for <event>`).

**When checks passed (PAN-6339):** the PR watch notices, the PR waits and the CI waits judge with one pure rule, `src/lib/ci/checks-rule.ts`, so they cannot disagree. A head's check rows hold only the jobs GitHub has created so far: right after a push that is an app's skipped check, and a job with `needs` appears only when the jobs it needs end. So rows alone can say red or pending, and green also needs the head's workflow runs to have finished. `confirmChecks` (`src/dashboard/server/services/pr-checks-confirm.ts`) makes that read, only for a watched or waited-on PR whose rows would pass, at most every 10 seconds per PR even when its rows or head change, and never again for a confirmed head until its rows change. It reads every page of the runs, and a failed read is pending and is retried after 60 seconds. At most 8 PRs are confirmed at once. For a watch this last check is made once the visible checks stayed passed for 5 seconds, because GitHub creates a job only when the jobs it needs end, and at most once every 60 seconds for each PR (PAN-7624). It holds the watch notices for at most 5 seconds. One that is pending, or not finished by then, is made again after 60 seconds, also without an event. Whoever was already told that the checks passed, or failed, is not told again after a last check that GitHub was not asked for (too soon after another read) or did not answer: only a `pending` that GitHub said counts for them. A push during a confirmation never passes as the old head's green (PAN-6867): the confirmation asks GitHub for the PR's head last and is pending when it moved, and a wait reads again when a change arrived during the read that met it. A head confirmed before the push is not asked about again, so a wait started in the seconds between a push and the webhook that reports it can still be answered for the old head; the answer names the head it is about. When the repository has a `ci.yml` (or, without one, any workflow) and no run of it exists for the head, the state stays pending until 10 minutes after the head's first check. After that the other checks decide, unless the PR conflicts, because GitHub starts no `pull_request` run for a conflicting PR. `CANCELLED` and `STALE` are no verdict. They read as pending until a later run of the same check passes or fails, and so does an aggregate job that failed only because the jobs it needs were cancelled (PAN-6178). In a CI wait, a cancelled run is superseded once a newer head is known, and pending until then. Boards and candidate lists still read the rows alone through `toChecksState`, and the merge gate keeps its own stricter reading in `cloister/pr-facts.ts`, where a cancelled check is red. A watch makes this last check once for each commit: when everybody who watches was told about it, it is not made again, also not after a restart (PAN-7641, PAN-7643). A failure is told once for each commit too, so the next commit that fails the same way is news.

## Example Consumers

### Bash / curl

```bash
curl -N -H "Accept: text/event-stream" \
  "http://127.0.0.1:3000/events/stream?types=activity.entry"
```

### Python (sseclient-py)

```python
import sseclient, requests, json

resp = requests.get(
    "http://127.0.0.1:3000/events/stream",
    params={"types": "activity.entry", "sources": "merge-agent,cloister"},
    stream=True,
    headers={"Accept": "text/event-stream"},
)
for msg in sseclient.SSEClient(resp).events():
    event = json.loads(msg.data)
    print(event["payload"]["message"])
```

### Node (EventSource)

```ts
import { EventSource } from 'eventsource';

const es = new EventSource('http://127.0.0.1:3000/events/stream?types=activity.entry');
es.addEventListener('activity.entry', (e) => {
  const event = JSON.parse(e.data);
  console.log(event.payload.message);
});
```

## First-Party Sidecar: `pan-tts`

The reference consumer is `pan-tts` — a local Qwen3-TTS daemon that reads new `activity.entry` events and speaks them through the user's default audio output. See the `pan-tts` skill for the recipe. `pan-tts` is optional; no part of the pan core depends on it.

## Implementation Notes (for the route author)

When this contract is implemented, the route should live at `src/dashboard/server/routes/events.ts` and follow the existing SSE pattern established by `specialists.ts:1531`:

1. Build a `ReadableStream<Uint8Array>` whose `start(controller)` does:
   - Parse `since` / `Last-Event-ID` and, if present, call `eventStore.readFrom(sequence)` to enqueue missed events.
   - Subscribe to `eventStore.streamEvents` (Effect Stream) and enqueue each event as an SSE frame, applying filters in-memory.
   - Emit a `:\n\n` keepalive comment every 15 s.
2. Wrap with `Stream.fromReadableStream` and return via `HttpServerResponse.stream(effectStream, { headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' } })`.
3. Register the route in `server.ts` alongside the other routes. Bind to `127.0.0.1` at the server level — do not add per-route network checks.
4. Add a `GET /events/version` route returning `{ version: 1, catalog: [...] }` for capability discovery.
5. Unit-test the filter logic; integration-test with a fake event store that appends a handful of events and asserts the consumer receives the expected subset.

No blocking FS or exec calls in the handler — standard dashboard-server rules apply (`CLAUDE.md`, `sync-sources/rules/no-execsync-server.md`).
