# Serving agents to outside callers

Developer notes for PAN-8206. The user's page is
[Let an outside agent ask your bot](../../configuration/serving-agents.mdx).

Overdeck is an A2A 1.0 server here, for the managed bots that the operator published. It has one JSON-RPC endpoint for each
publication, `POST /a2a/:id`, and a card at `/a2a/:id/.well-known/agent-card.json`. No computer is linked, and no dashboard credential works at that endpoint.

## Who owns what

| State | Owner | Written by |
| --- | --- | --- |
| `served_agents`: address, bot, card text, tags, reach | `src/lib/fleet/serve-publish.ts`, `publishServe` | the operator's routes |
| `served_callers`: label, hash of the credential, last access | the same module | the same; a request moves the last access |
| The right behind a credential | `managed_bot_grants`, principal kind `a2a` ([authority](../managed-bots/authority.md)) | the same transaction as the caller |
| Contexts and tasks | the side chats and messages of the bot ([chats](../managed-bots/chats.md)) | `src/lib/fleet/serve-receive.ts`, `receiveServe`, through the door below |
| The record of a message or refusal | the [delegation log](./log.md) | `receiveServe`; `settleServed` adds the outcome |
| What the operator sees (`ServingView`) | nobody; it is derived on read | `publishServe().view` |

The routes are in `src/dashboard/server/routes/agent-serving.ts`. The door to the bots is
`src/dashboard/server/services/managed-bots/served-door.ts`: it names the caller and adds no rule. The screen is
`src/dashboard/frontend/src/components/Agents/directory/serve-grants.tsx`.

## Identity

| A2A | Overdeck |
| --- | --- |
| Address of the agent | 32 random hex digits. Publishing again makes a new one. |
| `contextId` | the id of a side chat that belongs to this caller |
| Task `id` | the id of the caller's message in that chat |
| `messageId` | the operation id. The same id gives the same task, and with other content it is refused. |

A conversation can be named as the target only when it belongs to a managed bot, and then the bot is published. A conversation without a bot has no
grants and no boundary, so nothing would limit a caller there. The named conversation itself is never readable.

A2A has no field for a project, so a caller has at most one, chosen by the operator.

## Requester and approver

The **requester** is the caller. Its credential alone says who it is; a role, metadata or a sentence in the message counts for nothing. The credential is checked before the
body is read, for each chat, message and tool of the bot, and again before the answer leaves. So a revoke stops an answer that was already on its way.

The **approver** is the operator, in their own sign-in. Publishing, adding, revoking and unpublishing need a principal with the right `administer`, which
no token has. A job for an outside caller may only `reply` and `finish`
(`FOR_OUTSIDE` in `authority-effects.ts`). Every other step is refused with `outside-caller`, and no question reaches the operator, who does such a step in their own chat. That includes a
connected tool that the operator allowed without asks: it uses the operator's account, and it was allowed for their own use of the bot. `list_bot_abilities` shows no tools to such a job. Chat text, task ownership, a schedule, a relay identity and worker ancestry grant nothing.

The chat belongs to the caller, so the inbox of the bots does not show it to the operator. The list of conversations leaves it out too. `ServedCaller.conversation` names the one the caller wrote in last, the screen links it, and it opens for the operator only.

The bot reads outside text with a mark that it is untrusted (`handed` in `chats-resume.ts`), and its context has a section about who it talks to (`managed-bot-context.ts`).
The mark helps the model. The limits do not depend on it.

## What a caller can have read out

The instructions and purpose of the bot, the text of its skills (`read_bot_skill`), and, with a project, its files and the saved facts about it. The form for a new caller and the user's page
name all of these. When something new becomes readable for such a job, change both.

## Rules to keep

- **Everything that is not served looks the same.** Not published, unpublished and out of reach are one 404. A caller that nobody knows leaves no log row, so nobody can fill the log from outside.
- **Reach is checked for each request** (`reachesServed`), from the ingress and the peer address. A forwarded header cannot make a request local, and a channel of a linked computer reaches nothing here.
- **A new credential is in one answer only.** The database has a hash. The screen keeps the credential in the state of the open panel, outside the query cache, the address and the toasts.
- **No text of a request in the log.** A row has the length of the message.
- **Refusals have fixed texts** (`REFUSALS` in `serve-receive.ts`). Never put a cause, a path or a name of another bot into one.
- **`SendMessage` never waits.** It answers with the task, and the caller polls. `configuration.returnImmediately` is not read.
- **Bounds:** 256 KB for a body, 240 requests a minute and 60 new messages an hour for a caller, 5 contexts with a session, 50 callers for a bot.

## Test evidence

All data is made up, and no test starts a live agent.

| Part | Test | It proves |
| --- | --- | --- |
| publish | `src/lib/fleet/__tests__/serve-publish.test.ts` | opt-in, card content, each reach, credentials and hashes, revoke, unpublish, refusals for everybody but the operator |
| receive | `src/lib/fleet/__tests__/serve-receive.test.ts` | contexts of two callers, repeats, cancel, limits, each refusal, no approval from text, log rows, the client of PAN-8205 against this server |
| screen | `src/dashboard/frontend/src/components/Agents/directory/__tests__/serve-grants.test.tsx` | revoke of one caller, a credential shown once, a paused bot, refusals, empty and offline states |
| page | `src/dashboard/frontend/tests/pan-8206-serving.spec.ts` | the whole path with the keyboard on a real dashboard, at desktop and phone width |

The Playwright file does not run in CI, because it needs the built dashboard. Run `npm run build` first. The clickable mockup is
[pan-8206-serving-mockup.html](../design/pan-8206-serving-mockup.html).

**Not tried live, so unverified:** a request over the overdeck.ai relay or Tailscale Funnel, an A2A client of another vendor, and an outside text against a live Claude Code bot.
