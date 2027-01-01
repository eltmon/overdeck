# One writer for a vendor

Developer notes for PAN-8213. The user's page is [One writer for a vendor](../../configuration/vendor-ownership.mdx).

One managed bot of this computer, the **owner**, is the only agent that can change something in one account at one vendor. Being the owner approves nothing: the operator decides about each call.

## Who owns what

| State | Owner | Written by |
| --- | --- | --- |
| `vendor_owners`, `vendor_credentials` and `vendor_credential_parts` (salted digests), `vendor_writes`, `vendor_owner_history` | `src/lib/fleet/owner-assign.ts` | `assignOwner`, `transferOwner`, `releaseOwner`, `startWrite`, `endWrite` |
| The tag `write:<vendor>` | nobody; `writeTags` derives it on read | nothing stores it, so no typed or imported tag can give it |
| The id of a vendor | `src/lib/fleet/owner-vendors.ts` | pure functions: aliases, domains and addresses lead to one id |
| What a launch leaves out | nobody; `restrictOwner` in `src/lib/fleet/owner-restrict.ts` works it out at each launch | |
| `vendor_write_requests`: a change that an agent asked the owner for | `src/lib/fleet/owner-route.ts` | `src/dashboard/server/services/managed-bots/write-route.ts` |
| The decision about a step | `managed_bot_effects` ([authority](../managed-bots/authority.md)) | the broker; `clearWrite` adds the grant of the owner |
| The record of a request, a refusal and an outcome | the [delegation log](./log.md), route `owner` | `src/lib/fleet/owner-log.ts` and `write-route.ts` |

The routes are under `/api/agent-directory/vendors` in `src/dashboard/server/routes/agent-directory.ts`. The screen is `src/dashboard/frontend/src/components/Agents/directory/owner-route.tsx`, and
`needs-you-feed.ts` links to it.

## Assign

One row for each vendor and account has the owner and a **revision**. Each change raises the revision, and a released account keeps its row, so an old revision never counts again. `transfer` and `release` make the account
`draining`: every grant is void at once, nobody has the tag, and the next owner begins when the writes that run have ended, or after `WRITE_MAX_MS` (10 minutes).

A credential can be several headers. The account knows them together and each one alone, so a server that sends only one of them counts as one that writes. A header that a read-only key is sent with too, such as the key of a proxy, does not.

One credential belongs to one account. So two projects with the same key cannot name two owners. The same account with two different keys is known only by its account name.

The owner is always a managed bot of this computer. A role is not one agent, and an external agent or another computer would need the key itself.

## Restrict

While a vendor has an owner, a launch leaves out the MCP servers, variables and files that hold a key which can write there. `src/lib/fleet/owner-sources.ts` is the one list of
the places: `VARIABLE_SOURCES` and `FILE_SOURCES`. The guard works through it, and `owner-sources.test.ts` fills each entry with a key and starts an agent. A new place is a new entry, and the test fails until it can fill it.
MCP servers are not in the list, because they come from one door. The doors that ask:

| Door | What it does |
| --- | --- |
| `src/lib/mcp/agent-injection.ts` | leaves out MCP servers, and adds `--strict-mcp-config` for agents that work on their own |
| `launchAgentPane` in `src/lib/terminal-backends/launch.ts`, and `src/lib/runtimes/ohmypi.ts`, which starts its own session | `guardPane`: leaves out variables, for every harness and for a fresh, resumed or recovered pane. See below. |
| `launchWorkspaceEnv` in `owner-restrict.ts` | leaves the variables out of the `.env` of the workspace, which the launcher exports after `guardPane` has run. `workspaceEnv` of `LauncherConfig` is required, so a launch path that forgets it does not compile. |
| `src/lib/agents/provider-env.ts` | the exports of the model in the launcher, by value only, and the same as `guardPane` for processes without a pane |
| `src/lib/agent-isolation/launch.ts` | makes files with a key unreadable in the sandbox, and empties the variables that come from `~/.claude/settings.json` there |
| `src/lib/agents/worker/start.ts`, `src/cli/commands/spawn.ts` | `requireBoundary`: no worker without the sandbox of Claude Code |
| `src/lib/fleet/client-send.ts`, `src/dashboard/server/routes/fleet-work.ts`, `write-route.ts` | `requireNoCredential`: no brief with a key in it |
| `src/lib/browser/agent-browser.ts`, `browser-agent-sign-in.ts`, `self-requests.ts` | no tab, sign-in or secret of the vendor for an agent |
| `agent-cookies.ts`, `agent-har.ts`, `agent-logs.ts`, `agent-download.ts` in `src/lib/browser/` | no cookie, recorded request or download of the vendor for an agent, also from a tab on another site |
| `src/lib/remote/vm-setup.ts` | copies no sign-in for GitHub or GitLab to a remote computer |
| `conversation-permission.ts`, `session-permission-guard.ts` in `src/lib/overdeck/` | nobody can allow the tool in a session from before |
| `memory-abilities.ts` | `clearWrite`: only the owner, and each call waits for the operator, also one that the vendor calls read-only |

`guardPane` takes the variables out in two steps. It filters what Overdeck gives the pane (the secrets file of the project and the variables of the launch) by name and by value. Then it puts a shell in front of the launcher, which
drops what the terminal itself has, and replaces itself with the launcher. Only the variable of a model key may have a name that fits an owned vendor. If the owners or the keys cannot be read, the pane does not start. So a new way to
start an agent is covered when it goes through `launchAgentPane`, and has to call `guardPane` itself otherwise.

A key that the operator registered as read-only stays available. Overdeck cannot check that, so the vendor has to enforce it.

## Route

`POST /api/workers`, `POST /api/fleet/workers` and `POST /api/self/workers` accept the capability `write:<vendor>` and an `account`. `startMatchedWorker` hands such a request to `ownerWrites.ask`, which never looks for another target.

1. `ask` takes the caller from the credential, finds the owner, and stores the request. The requester gets the id of a stand-in worker, so `pan worker wait`, the report and the stop work as for a remote worker.
2. A pass each 5 seconds opens a side chat of the owner and sends the task there, with the house rules. The text of the requester is quoted and marked as information.
3. The request is a principal of its own, `write/<id>`, with a grant of its own. So no right of one request reaches another, and ending the request ends its grant.
4. Each step waits at the broker. When the operator has decided, the owner is told once more, at most 10 rounds.
5. The answer of the owner becomes the report of the stand-in, and the outcome goes to the log.

**When the owner cannot work** (`blockOf`: paused, archived, gone, or not for the project), the request is `blocked` and the operator gets one entry in Needs you. They wait, cancel or choose another owner. No code chooses for them.
A request that nobody had begun goes to the next owner of the account. One that was begun ends, together with its grant and its open questions, because a part of it may be done.

Limits: 24 hours for a request, 20 open ones for a requester, 3 tries for a message that could not be stored. A call whose result nobody knows is never repeated.

## Requester and approver

The **requester** supplies the task. It is the operator, the command line, or an agent of this computer for its own issue; the session of a bot, a linked computer and a member are refused. The **approver** is the operator with an authenticated session:
assigning, transferring, releasing and deciding need `directory.editor`, which no token has, and the decision about a step needs `administer` at the broker. No code derives an approval from a chat or task text, from who owns an
issue or made a schedule, from a relay, or from the parent of a worker.

## What the log keeps

One chain for a request: who asked, the owner and the revision of the ownership, each grant, each decision of the operator, the outcome, and the version of the fleet policy. People outside stand there as a digest. The log never holds a key,
an argument of a call or an answer of the vendor. A reader without access to the whole log does not see the owner. Servers that a launch leaves out are no refusals, because nobody asked for them, so they have no row.

## What stays open

- An agent that runs keeps what it had until it starts again. Renewing the key at the vendor ends that at once. `accountOfServer` does not know the new key, so `accessOf`
  counts it as one that can write, at every account the vendor has here. Steps and the log go on with that, because both take the account from the grants of `clearWrite`. `assignOwner` at the current revision registers the new key.
- Without isolation, an agent can read every file of the user, and Claude Code gives it `env` from its settings. `OPEN_WITHOUT_ISOLATION` in `owner-sources.test.ts` has the sources that stay open there.
- A file in no entry of `FILE_SOURCES`, or one that is made after the start of a sandboxed agent, stays readable.
- The verification gates get the secrets file and the workspace `.env` (`buildQualityGateEnv`), and they run code that an agent wrote.
- A variable that only the terminal has, whose name says nothing about the vendor, is found only when the dashboard has it too or a known source names its value.
- Pipeline agents and conversations without isolation get no key at their launch, but they can read the files of this computer. They are not stopped, because that would stop all work of an operator without isolation.
- Overdeck's own work (tracker updates, `pan task push`, merges) is done by the host and not by an agent, so it is not covered.
- Each computer has its own owners. A remote computer from before the rule keeps the sign-in that it got.

## Test evidence

All data is made up. No test calls a vendor or starts a live agent.

| Part | Test | It proves |
| --- | --- | --- |
| assign | `src/lib/fleet/__tests__/owner-assign.test.ts` | one owner for an account with two projects, two assignments at once, revisions, draining, no key in an answer, refusals for everybody but the operator |
| restrict | `src/lib/fleet/__tests__/owner-restrict.test.ts` | nothing in the tools, variables and files of a launch, for each harness with the real pane start, no start when the owners cannot be read, no worker without a sandbox, a decision for each call, a transfer voids what waited |
| every source | `src/lib/fleet/__tests__/owner-sources.test.ts` | each place of the list, for a start in the workspace and in `.swarm/worker-1`, isolated or not, fresh or resumed, with the `.env` loaded or not: a real launcher in a real pane start gives no key, and a sandboxed agent can read no file with one. The same start gives all of them while nobody owns a vendor. |
| route | `src/lib/fleet/__tests__/owner-route.test.ts` | one chain with requester, owner and decision, also with a renewed key, one entry for a stopped owner and no substitute, no approval from before a transfer, no second send after a restart |
| starts again | `resume-terminal-backend.test.ts` and `prime-agent-spawn.test.ts` | a resumed Claude Code and ACP agent and a fresh Prime Agent start without the variables |
| browser, remote | `agent-cookies`, `agent-har`, `agent-logs`, `agent-download` in `src/lib/browser/__tests__/`, `vm-setup.test.ts` | nothing of the vendor from a tab on another site, no sign-in on a remote computer |
| screen | `src/dashboard/frontend/src/components/Agents/directory/__tests__/owner-route.test.tsx` | the three decisions, the form, the change of the keys, refusals, empty, offline and private states, the chain in the log |
| page | `src/dashboard/frontend/tests/pan-8213-vendor-owner.spec.ts` | assign, ask, wait, choose another owner, cancel and end the rule with the keyboard on a real dashboard, at desktop and phone width |

The Playwright file does not run in CI, because it needs the built dashboard. Run `npm run build` first. The clickable mockup is
[pan-8213-vendor-owner-mockup.html](../design/pan-8213-vendor-owner-mockup.html).

**Not tried live, so unverified:** a real vendor account with a key that can write, a live Claude Code bot as the owner, and a sandboxed worker that looks for the key.
