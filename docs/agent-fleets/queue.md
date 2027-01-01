# Limits and the waiting line

Developer notes for PAN-8212. The user's pages are [Limit how much an agent does at once](../../reference/agents-directory.mdx#limit-how-much-an-agent-does-at-once)
and [When the target is busy](../../reference/workers.mdx#when-the-target-is-busy).

A target does a limited number of jobs at once. Whoever comes later waits in one line for that target, whatever door, project, name or caller the job comes with.

## Who owns what

| State | Owner | Written by |
| --- | --- | --- |
| `delegation_queue`: who waits and who runs, in `overdeck.db` | `src/lib/fleet/queue-admit.ts` | only that module |
| `delegation_limits` and `delegation_limit_history`: the limits and who set them | `queue-admit.ts` | `setQueueLimit` |
| When a job starts, and why one never will | `src/lib/fleet/queue-drain.ts` | one `drainQueue` for each home, in `src/dashboard/server/services/queue-drain-service.ts` |
| `queued.json` in the folder of a worker: what `pan worker list` and `wait` read while there is nothing else | `src/lib/agents/worker/queued.ts` | the two starts below |
| The record of the wait, the start and the end | the [delegation log](./log.md) | `ledgerLog`, in the same transaction as the line |
| The credential that a job came with, by its id | `src/dashboard/server/queue-grant.ts` | each door, from the credential and never from a body |

`packages/contracts/src/delegation-queue.ts` has the ticket of a waiting job, and `TargetLoad` in `agent-directory.ts` how busy a target is.

## The target

`QueueTarget.key` says who it is: `role:worker` for the workers of this computer, and the address with the tenant for an external agent. Two registrations of one address are one target.

| Work | Kept by | Standard |
| --- | --- | --- |
| A worker on this computer, also one that a linked computer asked for | `startWorker` (`src/lib/agents/worker/start.ts`) here | no limit |
| A task for an external agent | `sendClient` (`src/lib/fleet/client-send.ts`) here, before anything is sent | 1 |
| Work for a linked computer | `startWorker` there | the limit there |
| A managed bot, an owner of a vendor, a bot that is [served](./serve.md) | `maxRunning` of the bot, where it runs | the bot's own |

Local work without a limit has a row too, so a limit that is set later knows what runs. `mustStart` is for a step of Overdeck that cannot wait, the members of a council and the critics of a plan. It counts, also above the limit.

## The life of a row

`waiting → leased → active → ended`, and never back, except that a start that did not begin returns to `waiting` with its position (`returnQueue`).

1. **`admitQueue`** takes a place or joins the line, in one transaction, after every check of the door and before the budget. So a waiting job has no reservation, credential, worktree or process.
2. **`claimNext`** gives a free place to the first in the line. `seq` is the order, and no clock changes it.
3. The drain starts that job through `startWorker` or `sendClient`, as every other job. `startedQueue` makes it `active`.
4. **`releaseQueue`** frees the place at the first report of any status, at a stop, and when the drain finds the worker dead. A living worker without a report keeps its place.

If the line cannot be read or written, the start is refused. It never goes on without the limit.

### What is checked when the turn comes

`mayStart` looks at the credential as it is now, and at the parent. `again` applies the [fleet policy](./policy.md) of now and repeats the [match](./match.md); for the worker of a bot it asks for the work and the money of the bot.
The budget is reserved just before the launch, as without a line. A gone parent or credential blocks the start at the first look, and ends the job when it is still gone after `CONFIRM_MS`, because an agent that is started again has no token for a moment.

### How a job ends without a start

| Code | When |
| --- | --- |
| `queue-timeout` | its deadline has passed; the limit's `wait_minutes` set it when the job joined |
| `parent-ended`, `access-lost` | nobody would read the report, or whoever asked may not any more |
| the code of the match, the policy or the budget | it does not fit now |
| `canceled` | somebody who may see it canceled it |
| `start-lost` | its start was interrupted, and nobody can prove that nothing was started |

`end_reason` keeps the words until the drain has written them as the `failed` report of that worker, so a crash between the two loses no report.

**Cancel and start have one winner.** `cancelQueue` ends a waiting row in one statement. A leased one can be canceled until the log has admitted it; the start then finds the delegation canceled.

**After a restart** a lease of another process is looked at again. It goes back to its position only when the log proves that it was not admitted. A peer dashboard shares the database and never drains.

## The screen

`src/dashboard/frontend/src/components/Agents/directory/queue-controls.tsx` has `ControlsQueue` (the waiting jobs of one caller, in `ConversationPanel.tsx` and in the detail of **History**), the cancel button of the log, and the form for a limit in
**Capabilities**. `GET /api/agent-directory/log?state=queued&callerId=` has the jobs with their tickets, `GET /api/agent-directory/targets` the `load` of each target, and `POST /api/agent-directory/targets/limit` with its `history` the limit.
The place of a job is asked for again every 5 seconds while something waits. The mockup is `docs/design/pan-8212-queue-controls-mockup.html`.

## Requester and approver

The **requester** supplies the task. It sees its own place, how many run and how many places there are, and never whose jobs those are or what they say. It can cancel its own job. The **approver** is the operator with an authenticated session: only
`directory.editor` can set a limit or read who did, which no token has. Everything that needs a yes still asks for it where it did before.

A place in the line is not a grant. No code derives one from a task text, from who owns an issue or made a schedule, from a relay, or from the parent of a worker. The stored request names its credential by id, and the reasons are redacted before they are stored.

## Tests

| File | What it proves |
| --- | --- |
| `src/lib/fleet/__tests__/queue-admit.test.ts` | one line for each target through every door, cancel, the limit and its history |
| `src/lib/fleet/__tests__/queue-drain.test.ts` | order, the checks at the turn, expiry, restart, no second start |
| `src/lib/fleet/__tests__/log-query.test.ts` | each caller reads and cancels only its own job, with its place |
| `src/dashboard/server/routes/__tests__/agent-directory-targets.test.ts` | the load of a target, and who may set a limit |
| `src/dashboard/frontend/src/components/Agents/directory/__tests__/queue-controls.test.tsx` | the screen: places, cancel, the form, empty, private and offline |
| `src/dashboard/frontend/tests/pan-8212-queue-controls.spec.ts` | the same in a browser with a real line, at desktop and phone width; needs `npm run build` |

## What stays open

- The limit at an external agent counts the jobs of this Overdeck only. Overdeck cannot see what other computers send there.
- The page learns of a change when it asks again, so a place can be 5 seconds old.
