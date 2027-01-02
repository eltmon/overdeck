# Delegation log

Developer notes for PAN-8211. The user's page is
[Agents page: Delegations](../../reference/agents-directory.mdx#delegations).

One row in `overdeck.db` stands for one piece of work that somebody hands to a local worker, a linked machine or an
external A2A agent, or that a linked machine hands to this one. The row is a record for people. No code
decides from it, with one exception: a canceled row starts nothing.

## Who owns what

| State | Owner | Written by |
| --- | --- | --- |
| `delegation_log`: one row for each delegation, with a revision | `src/lib/fleet/log-ledger.ts`, `ledgerLog` | the doors and the workers' ends, below |
| `delegation_log_text`: the whole task, only with `full_text` | the same module | `open`; a trigger deletes it with its row |
| `delegation_log:` in the config: `full_text`, `retention_days` | `src/lib/config-yaml/delegation-log.ts` | the operator, in the global file; a project's file cannot set it |
| Tokens and cost | `cost_events`, read by `src/lib/overdeck/delegation-usage.ts` | the cost recorders; the log stores no amount |
| The routing decision behind a reviewer's worker | `review_route_decisions` (PAN-7867) | review routing; the row only names it (`selection.routeRef`) |
| Pages, numbers, export, cancel | `src/lib/fleet/log-query.ts`, `queryLog` | nobody; it is derived on read |

The shapes are in `packages/contracts/src/delegation-log.ts`.

## The life of a row

1. **`openDelegation`** (`src/lib/fleet/log-open.ts`) runs in every door before its first check. It works out the caller, the project
   and how the target is chosen, and never throws. The doors are `self-workers.ts`, `fleet-work.ts`, `machines-work.ts` (received
   work), `a2a-workers.ts` and `workers.ts`. Messages of outside callers to a published bot come from
   `src/lib/fleet/serve-receive.ts` ([serving](./serve.md)): direction `received`, route `a2a`, and the id of a chat message in place of a worker. A change at a vendor with one writer, and a refusal there, has the route `owner` ([owner](./owner.md)). `startWorker` opens the row itself when no door did, for example for the CLI.
2. The door hands the **id** on, so one request has one row, however many doors it passes. A body cannot name an id.
3. **`place`** records a chosen machine and what it was chosen over, or a whole decision by capabilities (`selection.match`, [match](./match.md)). `governed` adds the version of the fleet policy, its route and the names of the house rules (`selection.policy`, [policy](./policy.md)).
4. **`admit`** moves the row from `queued` to `running` in one SQL statement, after the budget and just before the launch or the send.
   It is false only for a canceled row, also when the write itself fails, and the start then ends with `DelegationCanceledError`.
5. **`reported`** and **`ended`** close the row by the worker's id: from `writeWorkerReport`, from the stand-in of a remote worker, from the
   stop route. The same report twice changes nothing.
6. **`settle`** runs before a read, at most every 5 seconds. It takes the report of a worker that could not write to the
   database, also a success up to a day after a reported failure, marks a dead worker `lost` or `stopped`, and deletes what is over.

`refuse` closes a row that got no worker. It leaves the row of a launched local worker alone, whichever door calls it, because the worker runs. Before `admit` the outcome is `refused`, after it `failed`, `rejected` or `unknown-delivery`.
A step of a [playbook](./playbooks.md) has `playbook` in its row: the id, the version, the run and the step. `?playbookRun=` reads the rows of one run. Only the service of the playbooks sets it, never a body.
The same request within `RETRY_JOIN_MS` after a refusal reopens its row; the fingerprint covers the caller, issue, target, capabilities and task.
Reopening sets route, target and selection back to the request and clears `reason`. How the earlier try ended stays in `decisions`, and its decision by capabilities in `selection.earlier` (the last five).

A linked machine of somebody else answers `202 { waiting: true }` while its owner has not decided, and sends nothing later
(D-10 of PAN-7886). `awaitsOwner` then sets `waits-for-owner`, with the sentence of that answer as the reason. The row is
`ended` because nothing more comes to it, but it has no `endedAt`, `startedAt` or `workerId`: the stand-in is dropped, and nobody
here knows what became of the request. The numbers count it as waiting.

A `blocked` report ends the row as `needs-input` while its worker may still wait. `ended` and `settle` therefore still take the end of such a worker.

A write that fails is logged and never stops the work.

## Requester and approver

The **requester** supplies the task and gets no right from the row. Who asks comes from the credential: a door names each field that it
takes from a body and never spreads the body into `openDelegation`, and a token's own agent wins over a `parentId` in the body. Only a
credential that belongs to no agent, such as the operator's, is believed when it names a parent. The **approver** is the operator with an authenticated
session. The log approves nothing, and no code derives a grant from it, from a task text or from the parent of a worker.

`delegationAccessOf` (`src/dashboard/server/routes/agent-directory.ts`) decides from the credential whose rows a request reaches:

| Credential | Reads and cancels |
| --- | --- |
| Browser session, paired device or phone, internal token, admin token | everything |
| Agent or conversation token | what it asked for itself |
| Linked machine, its operator | what that machine asked for |
| Agent on a linked machine, member, connector, other token | nothing: 403 |

The scope table comes first: reads need `read:costs`, which no agent's token has, so an agent reaches only the cancel route (`operate`).
Every function of `queryLog` applies the access before the filter. A row of somebody else answers 404, as an unknown id does. `forReader` also
leaves out the names in a decision that was made with somebody else's view ([match](./match.md)).

## Cancel

`cancel` names the id and the revision that the caller saw. It wins only while the row is `queued`. Otherwise the route answers 409 with
the row as it is: `stale-revision`, `already-running` or `already-ended`. It never stops a worker. For that the page uses the worker's own
route, `/api/workers/:id/stop` or `/api/fleet/workers/:id/stop`.

A row is `queued` during the checks of the request and while the job stands in the line of its target ([queue](./queue.md)). The route therefore calls `cancelDelegation`
of `queue-admit.ts`, which ends the row and its place in one transaction. `queue` of a record is its place there. `log-query.ts` adds it on read, and the log itself stores none.

## The page

`/agents?view=log` is `log-view.tsx`, `log-row.tsx` and `log-data.ts` in `src/dashboard/frontend/src/components/Agents/directory/`. No row may move under
the pointer, as in the issue list (PAN-8276):

- The list is drawn only when the numbers above it are read, have failed, or are 10 seconds late. Numbers that come after a failure wait behind
  **Show** in the line that said so.
- `useStillLog.ts` keeps the drawn rows and numbers while somebody is in the log, but only once both were drawn for the chosen filter (`ready`). `release` forgets
  what was drawn, so **Show**, **Try again** and another filter take the newest state. A drawn row still changes in its place. `useListHold` of PAN-8285
  ends when a page has read everything, so it does not cover rows that arrive later; its button `ListChanges` can replace the one here
  once both are on main.
- A row that waited keeps its height on a narrow page, the filter has a fixed width, and messages are toasts or stand over the page.

`delegation=<id>` in the address shows one delegation above the list, read by its id, so it is there whatever the filter is. The list waits for that read too.

"Narrow" is the width of the log itself (`@container`, 672 px), because the left column can make it narrow in a wide window.

## What is kept, and what never is

- A summary of 200 characters, and labels, reasons and the optional text. All pass `redactSensitiveText` before they are cut and stored. It removes known kinds of
  secrets; it cannot know a secret that looks like an ordinary word.
- Rows older than `retention_days` are left out of every read at once, and the next `open` or `settle` deletes them. `chosenRetention` reads the file itself for that:
  while the file has an error, or was missing or empty for less than a minute, nothing is deleted. `loadConfigSync` would give the defaults then.
- The export and the numbers stop at `DELEGATION_EXPORT_MAX` (10,000) rows, the newest first.
- Nothing from the log goes into telemetry; only the names of its routes are in the route list.

## Test evidence

| Part | Test | It proves |
| --- | --- | --- |
| ledger | `src/lib/fleet/__tests__/log-ledger.test.ts` | one row for a local, a remote and a received delegation, repeated reports, refusals and retries, unknown cost, no secret in either text mode, retention |
| query | `src/lib/fleet/__tests__/log-query.test.ts` | counts and rates, estimates, filters, pages, the same access for page, numbers and export, both ends of the race between cancel and start |
| view | `src/dashboard/frontend/src/components/Agents/directory/__tests__/log-view.test.tsx` | the top pair for a time, "Unavailable", the estimate label, the private state, the question before a cancel, reload, still rows |
| screen | `src/dashboard/frontend/tests/pan-8211-delegation-log.spec.ts` | the built dashboard at desktop and phone width: a really refused request, keyboard, export, empty, offline and private, the place of every row to half a pixel, the top bar |

The Playwright file does not run in CI, because it needs the built dashboard. Run `npm run build` first. Its linked machine
is made of rows in the database; no run against a second computer was made. The clickable mockup is
`docs/design/pan-8211-delegation-log-mockup.html`.
