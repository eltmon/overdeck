# Managed bot authority

Who may ask a managed bot for work, and who may approve what the bot does with it (PAN-8187). The bot's
profile is described in [Managed bot identity](identity.md). User pages:
[Who may ask a bot](../../configuration/bots.mdx#who-may-ask-it-and-who-approves) and
[Steps of a managed bot](../../configuration/to-approve.mdx#steps-of-a-managed-bot).

**A requester is not an approver.** A requester is whoever a job started from. An approver is the operator,
in person: a `root-session`, `device` or `phone` credential with the `approve` scope. Nothing else makes an
approver: no text, task sender, task ownership, schedule, relay identity, parent agent, grant or token scope.

## What exists and what does not

- A chat starts jobs ([Managed bot chats](chats.md)): one job for the session behind it, filed for the owner of
  the chat. A job filed at `POST /api/managed-bots/:id/requests` is kept, and nothing starts it.
- The driver of the chats passes the last words of each turn to the broker as one `reply`. A bot in a chat reaches the broker itself
  with `use_connected_tool` (`tool.call`, [Managed bot memory, skills and tools](memory.md)).
- `reply`, `finish`, `tool.call`, `thread.file` ([Managed bot routes](routes.md)), `issue.start` and `workers.start` ([Managed bot work](work.md)), and `app.connect` ([Accounts and apps](apps.md)) have executors. Every other action is refused with `no-executor` until an
  issue registers one in `ManagedBotEffectsDeps.executors`.
- Somebody in a connected chat or tracker comes in as `{ via: 'route', sender }`, with the principal kind `chat`, and only with a grant that the operator made with the route ([Managed bot routes](routes.md)).
- Rooms, questions between bots and shared work go through this admission and keep no second rule ([Managed bot rooms](rooms.md)).
- An outside caller of a published bot (PAN-8206) comes in as an ingress of its own, `{ via: 'a2a', caller }`, with the principal kind `a2a`.
  It uses the chats like a teammate. Its job may only `reply` and `finish`. Every other step is refused at once with `outside-caller`, also a connected tool that needs no yes, and nobody is asked because an outside text wants something.
  Work for another bot and suggested facts are refused for such a job too. See [Serving agents](../agent-fleets/serve.md).
- A bot has three built-in tools, `Read`, `Glob` and `Grep`. The settings of its launch let them read its working
  directory and its own attachment folder, and nothing else (`src/lib/agent-isolation/claude-settings.ts`), because a teammate
  can be the requester. The Claude project directory of the session is denied too: Claude Code keeps the transcripts of all
  sessions with the same working directory there. So a bot cannot read a tool result that Claude Code has put into a file. The tests check the generated settings. In a [live trial](../../.pan/uat/pan-8445/claude-code.md) on Linux (2027-01-01, Claude Code 2.1.358), Claude Code refused to read `config.yaml` of the Overdeck home and had no shell. It adds two tools of its own, `advisor` and `mcp__easel__chart`. The attachment folder and the transcripts were not tried there.
- A connected bot (OAuth client) keeps its sign-in, tokens and tasks. Being connected gives no right to
  ask a managed bot.

## State ownership

All tables are in `overdeck.db` of the computer that holds the bot's profile. They cannot be derived from
git or a tracker, so they are state.

| State | Owner | Notes |
| --- | --- | --- |
| `managed_bot_grants` | `src/lib/overdeck/managed-bot-authority-records.ts` | One person or bot, one managed bot, the rights `view`, `request`, `reply`, `stop`, the projects and an end. `administer` and `approve` cannot be granted. `parent_id` names the grant of a Discord role that this one came from ([messengers](messengers.md)); it ends with that one. |
| `managed_bot_jobs` | the same | One request, its requester, its parent job, its session and its status. One session works on one job. |
| `managed_bot_receipts` | the same | Append-only: triggers refuse an update and a delete. |
| `managed_bot_effects` | `src/lib/overdeck/managed-bot-effect-records.ts` | One exact step. The arguments are deleted when it is over; the digest stays. |
| `managed_bot_notes` | the same | The thread of a job: the bot's answers and the fixed refusal sentence. |
| Live rights of a job | nobody; derived | `managedBotJobAccess` reads the grant, the bot and every job above at each check. |

Rules the stores keep:

- **Rights only shrink.** A job of a job has the rights and projects that all jobs above it have.
- **One operation, one result.** Requests and steps are unique by host, bot and operation id. The same id with
  other content fails with `operation-reused`.
- **An approval is for one digest, once.** The digest covers the job, bot, host, action, target, arguments,
  revision, expiry and a random value. Taking the step is one conditional update.
- **A revoke works at once.** It ends the grant, stops the open jobs under it and drops the steps that wait,
  in one transaction. That includes a job whose parent has ended. An expired grant blocks at once too, and its
  jobs are stopped before the same person gets a new grant, so old work never goes on.
- **Unknown stays unknown.** A step that was running when the server stopped becomes `unknown`. Nothing runs it again.
- **Receipts hold no content.** They name the person, the bot, the action and a code. They never hold the
  target, arguments, request text or an error's text.
- **A renamed project fails closed.** A grant names project keys. After a rename, the old key matches nothing.

## Authorization

| Caller | Ask, see, stop | Approve a step, read this view, revoke | Add a grant |
| --- | --- | --- | --- |
| Operator in person (browser session, paired device or phone with the scope) | yes | yes, with `approve` | yes, with `admin` |
| Internal token (CLI, agents that are not isolated) | yes, as the operator | no | no |
| Teammate, chat person, connected bot, linked computer | what a live grant says, and only their own jobs | no | no |
| Outside caller of a published bot (A2A) | its own chats and tasks with that one bot | no | no |
| Session of a managed bot | through its job, never more than the job's requester | no | no |
| Other access token or agent token | no | no | no |

The check runs at admission, when the job starts, when the bot asks for a step and again at the approval. So a
pause, a restart or a long wait cannot carry old access on. A step then runs only if the project's rules allow it, an executor exists, and the target
still has the revision that was asked for.

An agent that is not isolated can read the internal token, so its requests count as the operator's
([Agent isolation](../AGENT-ISOLATION.md)). It still cannot approve. This is not a wall against a process
that runs as the operator's own user and edits the database.

The session of a bot is always held to its boundary, also with agent isolation switched off. The boundary has
two layers, because the sandbox of Claude Code holds Bash commands only:

1. **The tools.** The launch command carries `--tools=Read,Glob,Grep` (`DELEGATED_TOOLS`) and
   `--strict-mcp-config` with the `overdeck` server alone. This is an allow-list: other built-in tools start cloud
   sessions, write to other sessions or schedule work, and a tool that a later version adds is closed as well.
2. **The settings.** Deny rules for the known dangerous tools, no writable workspace and no network domains.

`finishIsolatedLaunch` refuses a launch whose command would lack the settings or the tool list, and only then
sets the job to `brokered`. Before that, the session can read its own job and do nothing else.

## Code

| Part | File |
| --- | --- |
| Shapes and rights | `packages/contracts/src/managed-bot-authority.ts` |
| Grants, jobs, receipts | `src/lib/overdeck/managed-bot-authority-records.ts` |
| Steps and thread | `src/lib/overdeck/managed-bot-effect-records.ts` |
| Which session works for a bot | `src/lib/overdeck/managed-bot-runner.ts` |
| Admission: the one decision for every door | `src/dashboard/server/services/managed-bots/authority-admission.ts` |
| Broker: propose and decide | `src/dashboard/server/services/managed-bots/authority-effects.ts` |
| Routes | `src/dashboard/server/routes/managed-bots.ts` |
| Fences | `src/dashboard/server/isolated-agent-fence.ts`, `team-member-fence.ts`, `ws-auth.ts` in the same folder |
| Boundary of a bot | `buildDelegatedIsolationPolicy` in `src/lib/agent-isolation/policy.ts`, used by `launch.ts`; the flags are in `isolationSettingsArg` (`launcher-lines.ts`) |
| Operator's view | `src/dashboard/frontend/src/components/bots/authority-review.tsx`, `managedBotAuthorityApi.ts` |
| Row in Needs you | `managedBotNeedsYouRows` in `src/dashboard/server/services/needs-you-feed.ts`; names the bot only |

The clickable mockup is [managed-bots-authority-mockup.html](../design/managed-bots-authority-mockup.html).

## Test evidence

Run from the repository root, except where noted. All of them use temporary homes, made-up people and fake
targets. No live provider takes part.

| Item | Test | Proves |
| --- | --- | --- |
| admission | `src/dashboard/server/services/managed-bots/__tests__/authority-admission.test.ts` | A person without a grant is refused before a session exists; text, schedules and parents add no right; a child job never has more than its parent; a revoke stops the open work, also below a job that has ended, and new access does not bring it back; a session without a confirmed boundary can only read its job. |
| effects | `src/dashboard/server/services/managed-bots/__tests__/authority-effects.test.ts` | Two approvals run a step once; a changed commit, argument, host or access blocks it; a bot session cannot approve or answer a permission prompt; a secret in the arguments is refused; an unknown result is not run again; the generated launch command names exactly three built-in tools. |
| review | the same file, `review.ac1` and `review.ac2` | The requester reads one fixed sentence and never the step; a resume checks the access again; the record is the same after the database was reopened, and an old approval cannot be used. |
| review | `src/dashboard/frontend/src/components/bots/__tests__/authority-review.test.tsx` (from `src/dashboard/frontend`) | The whole step with its requester, access and path; deny, approve once, take away; hidden characters are written out; no view without the right; error and empty states. |
| review | `src/dashboard/frontend/tests/pan-8187-managed-bot-authority.spec.ts` (Playwright, after `npm run build`) | The same in a browser against an isolated dashboard at 1280 and 390 px, from the keyboard, and offline. |
| review | `src/dashboard/server/services/__tests__/needs-you-list.test.ts` | Only a person who may approve gets the row in Needs you. |
