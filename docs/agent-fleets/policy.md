# Fleet policy

Developer notes for PAN-8209. The user's page is [Fleet policy](../../configuration/fleet-policy.mdx).

The operator says once who gets which work and which rules go along. Each delegation takes one snapshot of that and keeps it to its end.

## Who owns what

| State | Owner | Written by |
| --- | --- | --- |
| `fleet.yaml` beside the context layers (`fleetPolicyFile` in `src/lib/context-layers/layers.ts`) | the operator; the project's repository | a person; no route and no tool writes it |
| What the files mean, and each error with its place | `src/lib/fleet/policy-compile.ts`, `compilePolicy` | nobody; a pure function |
| `fleet_policy_revisions` in `overdeck.db`: the number of each version, by scope | `src/lib/fleet/policy-load.ts` | `loadPolicy`, when what the files say has changed |
| The snapshot of a job: tags on top, who is forbidden, the rules, the preferences | `src/lib/fleet/policy-apply.ts`, `applyPolicy` | nobody; it lives as long as the request |
| `selection.policy` of a row: version, route, names of the rules | the delegation log ([log](./log.md)) | `ledgerLog.governed`, with `receiptOf` |
| The ownership table | `src/lib/fleet/policy-table.ts`, `policyTable` | nobody; a pure function |
| `~/.overdeck/context/fleet-policy/*.md`: the table as text for the harnesses | the same module, `writePolicyTables` | `pan sync`, the routes that change tags, and the timed look at the registry |

The shapes are in `packages/contracts/src/fleet-policy.ts`.

## From the files to a job

1. `loadPolicy` reads the operator's file and the project's file, and compares each tag and agent with the directory. It leaves that out only for a job that nobody matches under a policy without the route `*`, because no
   route concerns such a job. If the directory cannot be read, the job is refused (`policy-unchecked`). Nothing is cached, so an edit counts for the next job. The project's file is the one in the registered checkout; a copy in a
   workspace decides nothing.
2. `compilePolicy` returns routes, rules and problems. An unknown field is an error, so a typing mistake never drops a rule. A project can only add limits: what goes against the operator's file is refused, not ignored.
3. `applyPolicy` throws `FleetPolicyError` (`policy-invalid`) while an error concerns the job. `blockersOf` says which do: one in a route concerns that kind of work, every other one concerns all. The last valid version is only
   shown: all of it while nothing starts, otherwise the routes that are blocked. No job starts with it.
4. `resolveMatch` ([match](./match.md)) gets the preferences. Rank, then `tie_break`, then the id.
5. `requireAllowed` runs again just before the start, with the target that was chosen in any way.
6. `briefFor` takes every block of house rules and every single marker out of the task and adds the one that counts. A linked computer replaces the block with its own, so the operator's rules of the sender stand before it. An external agent gets the
   standard rules and those with `external: true`.

`startWorker` and `sendClient` take a snapshot when their caller brought none. So a council, a plan critic and a worker of a worker get the rules too, and `forbid` of `*` holds for them. A caller brings a snapshot only
in code; no field of a body becomes one.

**Not covered:** tasks for a managed bot in its chats (`send_bot_task`), handoffs, and lanes. They do not go through these two functions and have no row in the delegation log.

## The table

`policyTable` gives the page and the text the same rows. It uses the policy and the tags alone. Who can be reached changes from minute to minute, so the match at the start is the authority, and both say so.

The reader matters. `GET /api/agent-directory/policy` shows an agent only when `directory.list` shows it to the same credential; otherwise the entry has no id, name or computer. Problems and paths go to the operator only
(`directory.editor`), and only the operator can choose a project: an agent gets the policy of its issue, everybody else the operator's. The text can reach any session, so it names roles of this computer and no external agent.

The text has no time in it and is written only when it differs, so a second `pan sync` changes nothing. Without a `fleet.yaml` there is no text. `renderManagedLaunchContext` adds the project's text, or the operator's when the
project has no file of its own. `collectSyncInputs` has a digest of each `fleet.yaml`, so an edit makes the startup sync run.

Vendors with one owner come from the tags `write:<vendor>`, which are derived from the [owner of a vendor](./owner.md). A policy can forbid the owner, but it never names another writer.

## Requester and approver

The **requester** supplies the task and may name its kind. That chooses a route and gives no right. The **approver** is the operator with an authenticated session. House rules are text: they approve nothing, and no code
derives a grant from them, from a chat, from who owns a task or made a schedule, from a relay or from the parent of a worker. Rights are checked in `src/dashboard/server/services/managed-bots/authority-admission.ts`.

A refusal at a door names the line and the kind of error, never the text of the file or the name of an agent. Telemetry has only the name of the route.

## Test evidence

| Item | Test | It proves |
| --- | --- | --- |
| compile | `src/lib/fleet/__tests__/policy-compile.test.ts` | each error with its place, two files, no credential in a message, versions by scope |
| apply | `src/lib/fleet/__tests__/policy-apply.test.ts` | the next job follows an edit, a running one keeps its version, rules on every way out, a refusal before a start |
| ownership | `src/lib/fleet/__tests__/policy-table.test.ts` | the text for each harness, a second sync, what each reader gets |
| ownership | `src/dashboard/frontend/src/components/Agents/directory/__tests__/policy-ownership.test.tsx` | the page and the text from one look, the same choice as the matcher, restricted entries, the other states |
| screen | `src/dashboard/frontend/tests/pan-8209-policy.spec.ts` | the built dashboard at desktop and phone width: no file, an error, an edit of a tag, keyboard, offline, private |

The Playwright file does not run in CI, because it needs the built dashboard. Run `npm run build` first. No external agent of another organization got a task: in the tests the send is a fixture.
The clickable mockup is `docs/design/pan-8209-policy-mockup.html`.
