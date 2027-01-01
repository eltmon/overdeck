# Managed bot accounts and apps

The accounts of outside services that the operator connects for one managed bot: Google, one app through Composio, or an MCP server of this computer
(PAN-8197). What a grant of a tool is, and how a call is made, is in [Managed bot memory, skills and tools](memory.md). Who may ask and approve is in
[Managed bot authority](authority.md), and what starts a rule in [Managed bot automation](automation.md). User pages:
[Accounts and apps of a managed bot](../../configuration/mcp.mdx#accounts-and-apps-of-a-managed-bot) and
[Connect a Google account or an app](../../configuration/bots.mdx#connect-a-google-account-or-an-app).

**A requester is not an approver.** A requester gives a job its input: a person in a chat, a rule, a mail, a meeting. An approver is the operator in person, by a
credential with the right `administer`. Only the operator connects, widens, tests and disconnects an account, allows a tool and approves a step. No text in a chat,
mail, file or tool description does any of it, and neither does the owner of a task, who wrote a rule, a relay, a parent agent or `pan` in a shell.

**A connection gives nothing.** It is a source of tools. The operator then allows single operations of it, and an operation that changes something still waits for
a yes each time. When the bot asks for an account (`app.connect`), a yes to that only tells the bot that the operator has seen to it.

## What exists and what does not

- A connection belongs to one bot and one project. Two bots with the same account have two connections, two sign-ins and two sets of grants.
- Overdeck ships no Google client. The operator makes one. Nothing of Google or Composio runs through overdeck.ai.
- Each access of Google is a connection of its own. Google has no incremental authorization for desktop clients, and its file picker takes only `drive.file`. So
  a wider access is always another consent, and a sign-in that ends stops only itself.
- Mail is kept to labels by Overdeck, because Gmail has no scope for a label. Calendars are kept to the chosen ones by Overdeck, and to those the person owns by Google. Files are kept to the
  chosen ones by Google (`drive.file`), and to those of this connection by Overdeck.
- Google Chat is no part of this. It is a connected chat ([Managed bot routes](routes.md)).
- MCP servers of this computer are those under `mcpServers` in `~/.claude.json`. Overdeck reads the file at each use and keeps no copy. A server that Claude Code signs in to with OAuth, one
  with SSE and one with a `${…}` in its entry cannot be used.
- An open-ended operation is never offered (`src/lib/mcp/open-ended-tools.ts`): a shell, code, another tool, a raw request, or one that hands out a credential. It is known by its
  name, so a server can hide one. It then still asks each time, unless the server marks it read-only.
- The Session Vault holds transcripts and no credential, and `/mcp` is for clients that sign in to Overdeck. Both stay as they were. The relay for the calls of a bot is the
  broker (`authority-effects.ts`).
- A bot of a linked computer gets its accounts in the Overdeck over there (`other-computer`).
- A sheet is read once more right before it is written, because Google has no condition for cells. A change in that moment would be written over.

**Unverified.** No live account took part in a test. Google and Composio were stand-ins written from their references. These points are not stated there, or only for
another case, so look at them first with a real account:

| Service | Point |
| --- | --- |
| Google | Whether the file picker for desktop apps gives back `state`, and takes PKCE. Without `state` the sign-in for **Chosen files** is refused as foreign. |
| Google | The class of the two `calendar.events.owned` scopes. Google shows it beside the scope on the page of the consent screen. |
| Composio | The names of the marks on tools (`readOnlyHint`, `destructiveHint`). Without them every tool asks each time. |
| Google | How Gmail writes an unusual envelope address into `Authentication-Results`. A sender counts as proved only with one DMARC entry of `mx.google.com` that passed for the domain in `From`; a result that can be read in two ways proves nothing. |
| Composio | The types in the settings of an event, and what it answers when one is missing. Overdeck reads `config` of `GET /triggers_types/{slug}` as a JSON schema and refuses first. |
| Composio | Whether a 403 at the call of a tool is about that tool. Overdeck takes it so, and the connection goes on. |
| Composio | The list and the deletion of webhook subscriptions, and the form of `GET /webhook_subscriptions`. |

## Who receives which data

All calls go from the computer of the bot straight to the service.

| Receiver | What it gets |
| --- | --- |
| Google (`gmail`, `www`, `docs` and `sheets.googleapis.com`, `oauth2.googleapis.com`, `accounts.google.com`) | The client of the operator and the sign-in of the connection; searches; drafts with their files; events and guests; texts and cells to write |
| Composio (`backend.composio.dev`) | The API key of the operator; a random user id for each connection, which names no person, bot or project; the arguments of each call; the events the operator names, with their settings; the address of the webhook, when events are on |
| The app behind Composio | What Composio passes on |
| The vendor of an attached MCP server | The arguments of each call, with the key from `~/.claude.json` |
| The model provider of the bot | What a tool answered, and the text of a mail or meeting that started a rule, like everything else the bot reads |

Telemetry gets the name of the MCP tool `ask_for_account` and nothing of an account.

## State ownership

| State | Owner | Notes |
| --- | --- | --- |
| The Google client, the Composio key | `<OVERDECK_HOME>/secrets/apps/google` and `composio`, written by `src/lib/overdeck/managed-bot-app-secrets.ts` | Mode 0600, for all bots of this computer. `secrets/` is on the read-deny list of isolated agents. |
| The sign-in of one connection | `<OVERDECK_HOME>/secrets/apps/<connection>` | The refresh token of Google. The short token is only in memory. Composio keeps its sign-ins itself. |
| `managed_bot_apps` | `src/lib/overdeck/managed-bot-app-records.ts` | Bot, project, kind, access, account, limits, state. `epoch` grows when it reaches more. `cursor` says how far its events were taken. For Composio it names the account of an open sign-in, and the accounts that are still to be deleted there. |
| `managed_bot_app_history` | the same | Each change with its operation id, without names of labels or files. |
| `managed_bot_app_drafts` | the same | Ids of the drafts that the bot wrote. It can send no other one. |
| `managed_bot_app_accounts` | the same | Which connection an account of a tool grant belongs to. |
| `managed_bot_app_triggers` | the same | Which connection an event of Composio belongs to. |
| Grants, answers and steps | [memory.md](memory.md), [authority.md](authority.md) | The same tables as for every other tool. |
| An open sign-in | memory of the server (`apps-google-signin.ts`) | A port of `127.0.0.1` for at most 10 minutes. After a restart the person starts again. Composio is asked by the id in `cursor`. |
| Mail, events, files | the service | Overdeck keeps the quoted answer of a step for 24 hours, and the arguments of a step until it is decided. |

Rules the store keeps: a change names its version (`stale-version`); one operation id of a bot has one result (`operation-reused`); and a row is written before the answer goes out. The cursor
of mail moves after the runs are stored.

## Authorization

| Caller | See the accounts | Connect, limit, test, disconnect | Allow a tool | Ask for an account | Approve a step |
| --- | --- | --- | --- | --- | --- |
| Operator in person | yes | yes | yes | no need | yes |
| Internal token, `pan` in a shell | no | no | no | no | no |
| Teammate, chat sender, outside caller | no | no | no | no | no |
| Session of the managed bot | its allowed tools | no | no | `ask_for_account` | no |

A call of a tool passes these checks, each at the time of the call:

1. The grant is for this bot, the project of this job and this account, and the account is connected. The id of an account holds its `epoch`, so a grant made before it reached more is no
   grant for it now.
2. The vendor has no other owner ([One writer for a vendor](../agent-fleets/owner.md)). Google counts as `google`. A toolkit of Composio counts as the vendor behind it
   (`vendorOfToolkit`) and as Composio. For a program of this computer, its name, command, arguments, the names of its variables and the addresses in them count. That is a
   guess, so a program that names a gateway such as Composio counts for every vendor with an owner. Only the sources that Overdeck itself keeps to one vendor say `isKeptToVendors`. The two Google accesses that only read need no owner.
3. `prepare` looks the target up and refuses what is outside the limits. It gives the step its real arguments: the mail as Gmail has it, the event before and after, the text around a change, who can
   open the file. The operator reads those. The description of an event is shown with its markup, and a mail with the addresses behind its links, because the words of a link can name another address. A draft with a part that cannot be shown, and a file whose readers Google does not name completely (at most 1,000), are refused.
4. `revision` names that state, with the recipients or readers in it. It is computed again before the call, and another one ends the step.
5. The call does what was shown. A mail goes out as the bytes that were read. A document is written with `requiredRevisionId`, an event with its etag.
6. A time-out after a write is `unknown`, and Overdeck does not repeat it.

An error has a code and no word of the request or the answer. What goes to the Activity feed is the connection, the bot and the project.

## Recovery

| What you see | What happened | What to do |
| --- | --- | --- |
| `signed-out` | The service refused the sign-in. Only this connection stands still. | **Sign in again** with the same account. At Google its grants count again. At Composio each tool is allowed again, because Composio does not say whose account it is; the events are made anew for the new account, and the old account is deleted there. |
| The note that Composio did not make the events | The new sign-in works, but a trigger could not be made for it. The list of events is empty now. | Name the events again. |
| `other-account` | Somebody signed in with another account. | Sign in with the first one, or disconnect and connect the other. |
| `scope-missing`, `scope-more` | Google gave less or more than was asked for. Nothing was kept. | Check each box. For more: take the access of the client away at Google, then start again. |
| `no-client`, `no-key` | Nothing is saved for the service. | Save it under **Services**. |
| `server-missing` | `~/.claude.json` has no such server now. | Add it again, or disconnect it. |
| `account-missing` at an MCP server of this computer | Its key, address or program in `~/.claude.json` is another one now, so it can be another account. | Allow its tools again. |
| `api-off` | The API is off in the Cloud project. | Turn it on there, then **Test**. |
| `webhook-taken` | The Composio project has a webhook already. | Use another project for Overdeck. |
| `stale-version` | Another window changed the connection. | Look at it again. |
| A step is `unknown` | The call went out and no answer came. | Look at the service first. |
| The note about mail that could not be counted | The cursor was too old for Gmail (HTTP 404). Overdeck goes on from now. The note goes after a week. | Look at the mail of that time. |

## Code

| Part | File |
| --- | --- |
| Shapes, accesses and their scopes | `packages/contracts/src/managed-bot-apps.ts` |
| Connections, and who may change them: `grantsManagedBotApps` | `src/dashboard/server/services/managed-bots/apps-grants.ts` |
| What a kind of app has to do, and what a source of tools is | `apps-provider.ts`, `apps-source.ts` in the same folder |
| Google: `googleManagedBotApps`, its client, sign-in and operations | `apps-google.ts`, `apps-google-client.ts`, `apps-google-signin.ts`, `apps-google-mail.ts`, `apps-google-calendar.ts`, `apps-google-files.ts`, `apps-google-parts.ts` |
| Composio, and MCP servers of this computer | `apps-composio.ts`, `apps-providers.ts`, `src/lib/mcp/host-servers.ts` |
| Why a step was refused, in words | `apps-refusals.ts` |
| Operations that nobody gets | `src/lib/mcp/open-ended-tools.ts` |
| Grants and calls of every tool | `memory-abilities.ts`, `src/lib/mcp/remote-tools.ts` |
| The look for mail and meetings | `beat` in `apps-google.ts`, registered with `addScheduleBeat` in `src/dashboard/server/main.ts` |
| Routes | `src/dashboard/server/routes/managed-bots.ts` (`makeManagedBotAppsRouteLayer`); events of Composio arrive through `trigger-hooks.ts` |
| Page: `CardsManagedBotApps` | `src/dashboard/frontend/src/components/bots/apps-cards.tsx`, `apps-ask.tsx`, `apps-step.tsx`, `managedBotAppsApi.ts` |

Cards in a chat come from stored steps and connections (`apps-ask.tsx`), never from the text of a message. The clickable mockup is
[managed-bots-apps-mockup.html](../design/managed-bots-apps-mockup.html).

To add a service, write a `ManagedBotAppProvider`. Name its vendor in `writesAs`, or the policy for one writer does not hold for it. Mark as `readOnly` only what the service itself keeps
from changing anything.

## Test evidence

Run from the repository root, except where noted. All of them use temporary homes, made-up people, stand-ins on this computer and made-up keys.

| Item | Test | Proves |
| --- | --- | --- |
| grants | `src/dashboard/server/services/managed-bots/__tests__/apps-grants.test.ts` | Only allowed operations are listed; no bot gets or uses the account of another one; a tool or key that was taken away stops the next call; a write under another name does not pass the owner of a vendor; no credential in an answer, a record or a log; only the operator in person connects; events of Composio need the signature. |
| google | `src/dashboard/server/services/managed-bots/__tests__/apps-google.test.ts` | One briefing for a meeting, from the chosen calendars only; a new mail makes a draft and sends nothing; a changed recipient, range, event or reader ends the yes; a no leaves the draft and no word of it in the record; a sign-in that ends stops its own account alone. |
| google | `src/dashboard/server/services/managed-bots/__tests__/authority-effects.test.ts`, `automation-events.test.ts` | The broker finds a real password in an address and takes no link beside a mail address for one; an event starts rules of its own bot and project only. |
| grants | `src/lib/mcp/__tests__/remote-tools.test.ts`, `src/lib/fleet/__tests__/owner-assign.test.ts` | Calls to a program of this computer; a gateway such as Composio counts for every vendor with an owner. |
| cards | `src/dashboard/frontend/src/components/bots/__tests__/apps-cards.test.tsx` (from `src/dashboard/frontend`) | From the request in the chat to the page of Google and back; a cancel keeps nothing; text that looks like a card has no buttons; the exact recipients, lines and readers of a step; a denied mail says that the draft stays; limits, test, revoke, a lost sign-in, offline. |
| cards | `src/dashboard/frontend/tests/pan-8197-bot-apps.spec.ts` (Playwright, after `npm run build`) | The same in a browser against an isolated dashboard at 1280 and 390 px, from the keyboard: a request, a wrong client, a sign-in cancelled at Google, an MCP server with one tool, offline, disconnect. |
