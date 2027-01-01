# Playbooks

Developer notes for PAN-8214. The user's page is [Playbooks](../../configuration/fleet-playbooks.mdx).

A playbook is a file with steps. Each step is one delegation by capability ([match](./match.md)). A run keeps what was accepted and decides what may start next. It gives no right that the requester does not have.

## Who owns what

| State | Owner | Written by |
| --- | --- | --- |
| `playbooks/*.yaml` beside the context layers (`fleetPlaybooksDir`), and in a skill pack at its pinned commit | the operator; the project's repository; the pack | a person; no route and no tool writes one |
| What a file means, and each error with its place | `src/lib/fleet/playbooks-parse.ts`, `parsePlaybook` | nobody; a pure function |
| What is wrong compared with the agents, the grants and the policy | `src/lib/fleet/playbooks-validate.ts`, `validatePlaybooks` and `checkDefinition` | nobody; pure functions |
| `playbook_revisions` in `overdeck.db`: each version that was valid once, append-only | `src/lib/fleet/playbooks-load.ts` | `loadPlaybooks`, when the meaning of a file has changed |
| `playbook_runs` in `overdeck.db`: one row for a run, with its steps, evidence, question and decisions | `src/lib/fleet/playbooks-records.ts` | `playbooks-run.ts` only, by revision |
| What a run does next | `src/lib/fleet/playbooks-run.ts`, `runPlaybooks` | the one process that looks (`PLAYBOOK_LOOK_MS`) |
| What an agent gets, and what counts from its report | `src/lib/fleet/playbooks-evidence.ts` | nobody; pure functions |
| `playbook` of a row: id, version, run, step | the delegation log ([log](./log.md)) | `openDelegation`, from the service only |
| The list of playbooks as text for the harnesses | `src/lib/fleet/playbooks-table.ts` | `pan sync` |

`src/dashboard/server/services/playbooks-service.ts` connects the runner with the credentials, the directory and the door. The shapes are in `packages/contracts/src/fleet-playbooks.ts`.

## The life of a step

1. **Look.** `begin` reads the agents and the policy of that moment and checks the steps that are left with `checkDefinition`. An error stops the run with `playbook-invalid`.
2. **Ask.** With `approval`, and for each `write:<vendor>`, the run waits. The digest of the question covers the run, the step, the try, the version, the revision of the policy and the values that go out. If one of them changes, the old yes does not fit, and the operator is asked again.
3. **Write down.** The row goes to `starting` with the process that does it. Then `openDelegation` makes the row in the log, and its id goes into the run. All this is before anything starts.
4. **Start.** `startMatchedWorker` gets the brief and the tags, and does what it does for everybody: match, grant, policy, budget, place in the [queue](./queue.md), [owner](./owner.md) of a vendor, and the second match. `prefer` goes in as the last tie breaker.
5. **Judge.** `readEvidence` takes the last JSON block of the report and only the fields that the step declares. Then `stop`, `success` and `escalate` are judged. The rest of the report decides nothing.

`briefOf` writes only the values in `uses` into the brief. An agent never learns that there are others.

**After a restart**, `starting` means that the step may have started. `recover` asks the log and the queue. A worker is followed. A row that had not started is canceled first, so that nobody can start it later, and the step begins again. If nobody knows, the run
stops with `unknown-start`. An accepted step has its evidence in the run and is never done again.

Nothing is tried again by itself. `retry` begins the step that stopped, at most `TRIES_MAX` (3) times for a step. One requester has at most `OPEN_RUNS_MAX` (20) open runs, and the same open request with the same version and inputs is the same run.

A peer dashboard shares the database, so `main.ts` starts the timer only outside of it.

## Requester and approver

The **requester** supplies the choice and the inputs. The run keeps the id of the credential, never the key, and `credentialNow` resolves it again before each step. When it was revoked, the run stops with `access-lost`. The **approver** is the operator in their own sign-in
(`directory.editor`). Neither an agent's token nor the internal token of the CLI has that. Chat text, the owner of a task, a schedule, a relay and the parent of a worker give no approval.

| Route | Scope | Who |
| --- | --- | --- |
| `GET /api/playbooks`, `POST /api/playbooks/preview` | `read:state` | an agent for its own issue; the operator for every issue and project |
| `POST /api/playbooks/runs`, `…/:id/retry`, `…/:id/cancel` | `operate` | the same; an agent reaches its own runs |
| `GET /api/playbooks/runs`, `…/:id`, `…/:id/wait` | `read:state` | the same; a run of somebody else answers 404, like an unknown id |
| `POST /api/playbooks/runs/:id/decide` | `admin`, because it has no row in `route-scopes.ts` | the operator in person |

A linked machine, a member and the session of a managed bot have no access (403). A body with a field that the route does not know is refused, so nobody can send an agent, a tag or an approval along.

A caller that is no person, such as a trigger, may choose a playbook and give inputs. It gets the access of its own credential and nothing more.

A template (PAN-8199) uses `POST /api/playbooks/preview` with `text`. That is the validator of a real run on a text that is not saved, and it starts nothing. Three starter jobs of managed bots carry such a text. Their page shows it with who would get each step, and a person saves it as `~/.overdeck/context/playbooks/<id>.yaml` and starts it on the page below. See [Managed bot library](../managed-bots/library.md).

Problems go to an agent without the path of the file. Telemetry has only the names of the routes and the tools. Inputs and evidence are refused when they look like a credential, and reasons pass through `redactSensitiveText`.

## The page

`/agents?view=playbooks` is `playbooks-view.tsx`, `playbooks-trace.tsx` and `playbooks-data.ts` in `src/dashboard/frontend/src/components/Agents/directory/`. `TracePlaybooks` also stands in a conversation and in the detail of an agent, with the runs that this one asked for.

In the delegation log, `log-run.tsx` puts the rows of one run together, in the order of its steps. The evidence comes from the run. A reader without access to the run sees the rows and no evidence. The evidence waits like a new row while somebody is in the log, because it makes a row higher.

## Test evidence

| Item | Test | It proves |
| --- | --- | --- |
| validate | `src/lib/fleet/__tests__/playbooks-validate.test.ts` | each error with its place, a tag that nobody has, references, one meaning in two spellings, packs at their commit, the list for the harnesses |
| run | `src/lib/fleet/__tests__/playbooks-run.test.ts` | three steps through the real door with test agents, the exact briefs, missing evidence and failed conditions, a restart at each point, approval and a changed policy, access, retry, cancel, the routes |
| trace | `src/dashboard/frontend/src/components/Agents/directory/__tests__/playbooks-trace.test.tsx` | the groups in the log, two versions, evidence only for who may see it, a preview without a start, no decision for a peer |
| screen | `src/dashboard/frontend/tests/pan-8214-playbooks.spec.ts` | the built dashboard at desktop and phone width: empty, a missing role, a decision, the log, offline, private |

The Playwright file does not run in CI, because it needs the built dashboard. Run `npm run build` first. Its runs are stubbed, because a real one would start an agent. No live agent and no external provider got a step: in the tests the last call to
the harness and to the A2A client is a fixture. The clickable mockup is `docs/design/pan-8214-playbooks-mockup.html`.
