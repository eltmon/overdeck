# Managed bot identity

A managed bot is a profile Overdeck keeps for a bot that will run on one of the operator's
computers (PAN-8186). User pages: [Managed bots](../../configuration/bots.mdx#managed-bots) and
[`pan bot`](../../cli/bot.mdx). This page says who owns which state, who may change it, and which test
proves it.

A **connected bot** is something else: an external MCP client that signed in with OAuth. It keeps its
client id (`odc_…`), its sign-ins and its tasks, and nothing on this page changes it.

## What exists and what does not

A profile holds no session and no message. People work with a bot in chats, which are separate state
([Managed bot chats](chats.md)). `pan bot tell` to a managed bot answers `managed-bot-no-inbox`. A profile records
which projects and skills the bot may use. The chats enforce the projects. The bot reads the skills
as text ([Managed bot memory, skills and tools](memory.md)).

## State ownership

| State | Owner | Notes |
| --- | --- | --- |
| `managed_bots` | `src/lib/overdeck/managed-bot-records.ts` | One row per bot. Id `mb_` and 32 hex digits, owner `operator:<environment id>`, host, handle (unique per host, archived bots included), runtime, skills, pause and archive times, revision. |
| `managed_bot_projects` | the same | The project grants. `project-key-rename.ts` moves the grants of a bot on this computer when its project's key changes. |
| `managed_bot_operations` | the same | The operation ids that were answered, for retries. |
| Tasks | `src/lib/overdeck/bot-task-records.ts` | `insertBotTask` checks inside its transaction that a managed bot is active, so a pause and a send cannot cross. |
| Availability | nobody; derived | From the link supervisor at each read. |
| Sign-ins of connected bots | `src/lib/mcp/oauth-service.ts` | Read only here. |

The tables are in the `overdeck.db` of the Overdeck where the operator saved the bot, also when the
bot's host is a linked computer. That computer keeps a hidden copy once the bot has worked there
(`hostManagedBotChats` in `chats-host.ts`): no list there shows it, and only this computer uses it. The tables are made at the first use of
a database handle. `managed_bots` cannot be derived from git or a tracker, so it is state, not cache.

Rules the store keeps:

- **Identity:** a rename changes the name only. The host never changes.
- **Runtime:** stored resolved. A later change of a default leaves a saved bot alone. With no default
  model configured and none given, a create fails with `no-default-model`.
- **What is shown is saved:** the Bots page sends the harness, model and effort its preview shows, so a
  new model in an edit also changes the harness there. `pan bot edit --model` changes the model only.
- **Edits:** compare and swap on `revision`; a stale one gets `stale-revision` with the current number.
- **Retries:** every change carries an operation id. The same id with the same request returns the
  saved bot; with another request it fails with `operation-reused`. A retry is answered before the
  checks, because the host may be gone by then.
- **Stopping always works:** pause and archive need no link to the host. Edit, resume and restore do.
- **Pause and archive are independent:** a restored bot is still paused if it was.

## Authorization

| Caller | Read | Create, edit, pause, resume, archive, restore |
| --- | --- | --- |
| Operator: browser session or the CLI's internal token | all bots | yes |
| Access token, paired device, phone, linked computer, connector, agent token with `read:state` | all bots | `operator-only` |
| Connected bot (OAuth token) | managed bots and itself | `operator-only` |
| Isolated agent | no; the fence refuses the route | no |
| Teammate | `reader-not-allowed` | no |

The check runs twice: the write routes have no row in `route-scopes.ts`, so the gate asks for `admin`,
and `identity-directory.ts` accepts only the `root-session` and `internal-token` credentials, whatever
scopes another one has. An agent that is not isolated can read the internal token, so its `pan bot` calls count
as the operator's. That is the trust model of the whole CLI ([Agent isolation](../AGENT-ISOLATION.md)).

**Requester and approver.** Whoever sends a task is a requester. Only a separately authenticated
operator may approve a sensitive effect ([Managed bot authority](authority.md)). No profile field grants an approval, and none may be read as
one: not the purpose text, the owner, a task's sender, a schedule, a relay identity or a parent agent.

**Secrets.** The store has no field for one. A name, purpose, handle, model or skill that looks like a credential is refused,
unknown fields are refused, and an error names the field but never repeats its value. Telemetry sees
the route template and the command name only.

## Code

| Part | File |
| --- | --- |
| Shapes, limits, handle rule | `packages/contracts/src/managed-bots.ts` |
| Store | `src/lib/overdeck/managed-bot-records.ts` |
| Input, host and runtime checks | `src/dashboard/server/services/managed-bots/identity-profiles.ts` |
| Directory, authorization, name matching | `src/dashboard/server/services/managed-bots/identity-directory.ts` |
| Routes `/api/managed-bots` | `src/dashboard/server/routes/managed-bots.ts` |
| `pan bot` verbs | `src/cli/commands/bot-managed.ts` |
| MCP tool `list_bots` | `src/lib/mcp/tools-bot-tasks.ts` |
| Bots page | `src/dashboard/frontend/src/components/bots/identity-create.tsx`, `ManagedBotForm.tsx`, `managedBotsApi.ts` |

Skill names are checked for their form only. The page **Memory and tools** says when this computer does not have one.

## Test evidence

Run from the repository root, except where noted. All of them use temporary homes and made-up bots; no
live provider or real connected bot takes part.

| Item | Test | Proves |
| --- | --- | --- |
| profiles | `src/dashboard/server/services/managed-bots/__tests__/identity-profiles.test.ts` | On a real database file: two computers can have a bot of the same name with two ids; a rename keeps the id and grants after the database is reopened; a stale edit, a taken handle and an unlinked host each get their own error; an archived bot gets no task, and its history and the tokens of connected bots stay. |
| directory | `src/dashboard/server/services/managed-bots/__tests__/identity-directory.test.ts` | The browser route, the CLI verbs and the MCP tool list the same ids; every non-operator credential is refused on every write; an offline or unlinked computer shows as unavailable; an ambiguous name fails with the candidates; `pan bot tell` sends what it sent before. |
| create | `src/dashboard/frontend/src/components/bots/__tests__/identity-create.test.tsx` (from `src/dashboard/frontend`) | Cancel writes nothing; a saved bot shows its host and runtime, also after a reload; an invalid choice marks its field; pause, archive and restore work from the keyboard and write to no connected bot; empty, error and offline states. |
| create | `src/dashboard/frontend/tests/pan-8186-managed-bots.spec.ts` (Playwright, after `npm run build`) | The same flow in a browser against an isolated dashboard at 1280 and 390 px. |
