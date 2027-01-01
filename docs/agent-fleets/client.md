# Client for external A2A agents

Developer notes for PAN-8205. The user's page is
[Send work to an external agent](../../configuration/a2a-delegation.mdx).

Overdeck is an A2A 1.0 client here. A task at an external agent is a worker whose directory has a
`remote.json` with an `a2a` block and neither `state.json` nor `worker.json`. The dashboard process is
the only one that sends, follows and stops it.

## Who owns what

| State | Owner | Written by |
| --- | --- | --- |
| `a2a/agents.json`: address, binding, version, tenant, gateway name, key name | `src/lib/fleet/client-register.ts`, `registerClient` | `POST` and `DELETE /api/settings/a2a-agents` |
| The key | `src/lib/fleet/gateway-keys.ts` ([gateways](./gateway.md)) | the gateway routes and `request_secret` |
| One HTTP exchange: address, headers, limits, words of a refusal | `src/lib/fleet/client-transport.ts` | nobody; it keeps nothing |
| `agents/<worker>/remote.json`: message id, task id, deadline, outcome | `src/lib/fleet/client-send.ts`, `sendClient` | the run, before it sends and after each answer |
| `a2a/contexts/<hash>.json`: the agent's context id for one caller | `src/lib/fleet/client-context.ts` | the newest run of that caller |
| `agents/<worker>/reports/0001.json` and `files/` | `src/lib/fleet/client-parts.ts`, `partsClient` | the end of the run, once |
| The directory entry | `src/dashboard/server/services/agent-directory-a2a.ts` | nobody; it is derived on read |

The hash of a context covers the caller, the agent, its endpoint and registration time, the parent and the issue.
A change of any of them starts a new conversation.

## The run

`sendClient` checks the key and the budget, writes the receipt, and returns the id. The run then goes
on in the background and always ends in one of the outcomes of `DelegationOutcome`
(`packages/contracts/src/agent-directory.ts`). Three of them are easy to confuse:

- `not-delivered`: the request was refused, or never left. Sending again is safe.
- `unknown-delivery`: it may have arrived (`A2aError.mayHaveArrived`), and no task id came back.
- `lost`: the agent had confirmed the task, and Overdeck cannot learn the result.

A connection that breaks while a known task is polled is no outcome. The receipt gets `unreachableSince`, and the
polls go on until the deadline, with a pause that doubles from 2 to 30 seconds. An HTTP 429 slows them down in the same
way. Before a run ends as `lost`, the agent is asked to cancel the task. A stop writes no report, as for every stopped worker.

When the parent has ended in two checks in a row (`src/lib/agents/worker/parent-gone.ts`, every 10 seconds), the run is
stopped, as at a linked machine.

A send can take minutes, so it takes its turn from slots of its own (`slots: 'patient'` in
`src/lib/network/network-call.ts`) and waits for one until the deadline. Polls and cancels to the same host never wait behind it.

An answer is read in the dashboard's process, so `client-parts.ts` checks each limit before the work it limits: 32 MB,
1,000 parts, 50 files and 250,000 characters. A change there must keep that order.

After a restart `resumeClientRuns` (`main.ts`, not in a peer dashboard) polls every open run with a task id and ends the
others as `unknown-delivery`. It never sends a brief again.

## Requester and approver

The **requester** supplies the task. `handleA2aWorkerStart` (`src/dashboard/server/routes/a2a-workers.ts`) is
the one check behind both doors, `POST /api/workers` and `POST /api/self/workers`:

- It takes the caller from the credential, through `admissionManagedBotAuthority().identify`. For an
  agent's token both doors also take issue and parent from it (`handleA2aWorkerPost` at `/api/workers`). A `caller` in the body is ignored.
- It allows an agent of this computer and the operator. A managed bot, a member, a linked computer
  and a token without an agent get `403 no-grant`.
- An isolated agent reaches only `/api/self/workers`. The operator's registration is the approval
  of the target.

The **approver** is the operator, with an authenticated session or the root credential. Registering needs
the `admin` scope and the mutation check. Chat text, task ownership, a schedule, a relay
identity and worker ancestry grant none of this, and neither does a reply: `partsClient` puts it below a fixed line, and no code
reads a report to decide an approval.

A reply and its files are read by the operator (`GET /api/workers/:id/status`, `/files/:name`) and by the parent
(`GET /api/self/workers/:id/files/:name`, through `ownedWorker`). A linked computer gets a 404.

## What is never recorded

No error, log line, receipt or report contains the key or a body that the other side sent with a refusal.
`client-transport.ts` writes every refusal in its own words. The activity entry of a start names the
worker and the agent, not the task.

## Test evidence

All tests run against a loopback server or a stubbed `fetch`. No run against a live third-party agent was made, so
that is unverified.

| Part | Test | It proves |
| --- | --- | --- |
| register | `src/lib/fleet/__tests__/client-register.test.ts` | a card, both bindings, a moved endpoint, refusals, no key in any output |
| send | `src/lib/fleet/__tests__/client-send.test.ts` | caller metadata, contexts, one retry after 502, each refusal, deadline, stop, restart |
| parts | `src/lib/fleet/__tests__/client-parts.test.ts` | one file for a repeated picture, names, links in the file system, access, the directory entry |
| doors | `tests/unit/cli/worker-command.test.ts`, `tests/unit/lib/mcp/tools-delegate.test.ts` | flags, exit codes, `task_cancel` |
| screen | `DelegationReport.test.tsx`, `src/dashboard/frontend/tests/pan-8205-a2a-directory.spec.ts` | plain text, download by keyboard, disconnected and offline states, desktop and phone width |

The Playwright file does not run in CI, because it needs the built dashboard. Run `npm run build` first. The
clickable mockup is `docs/design/pan-8205/index.html`; `check.mjs` beside it presses through every state.
