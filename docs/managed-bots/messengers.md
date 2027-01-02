# Telegram and Discord for managed bots

How the operator connects a Telegram or Discord bot with a token of its own, and how its chats, topics, threads and roles reach the named bots (PAN-8195). Which named bot gets a message, and when
an answer goes out, is the same as for Slack: [Managed bot routes](routes.md). Who may ask and who may approve is in [Managed bot authority](authority.md). User page:
[Let people ask it from Telegram or Discord](../../configuration/bots.mdx#let-people-ask-it-from-telegram-or-discord). Feishu, Lark and Messages use the same parts; what is special there is in
[Feishu, Lark and Messages for managed bots](localchat.md).

**A requester is not an approver.** Somebody on the list of a connection, or with a role, can ask, read and get an answer, once the operator gave them a bot. Only the operator, with their own sign-in to
the dashboard and the `approve` right, allows a sensitive step. Nothing that is written in Telegram or Discord settles one. No grant is derived from a text, the owner of a task, a schedule, a relay or
a parent agent.

**No relay.** Overdeck talks to both services from this computer. Telegram is asked for updates (`getUpdates`), and Discord is heard over its gateway, a WebSocket that Overdeck opens. Nothing has to be
reachable from outside, and overdeck.ai sees nothing of it.

## What exists and what does not

- One connected bot serves all named bots behind it. Each answer stands there under its name, with the name of the named bot in the first line.
- Overdeck sets no webhook and removes none by itself. A webhook ends only after the operator has read its host and confirmed it. One that is set later stops the receiver and stays (`webhook-set`).
- Discord gets no privileged intent. So Overdeck reads the words only of direct messages and of messages that mention the bot. Everybody else's words stay unread, also in a thread.
- Messages that Discord cannot replay after a long break are not fetched later. Nobody counts them.
- Telegram cannot be asked whether a post arrived, and Overdeck does not look in Discord either. A post without an answer stays `unknown` and is not sent again.
- A message for a bot gets 👀 when Overdeck has it, and 👍 when the turn of the bot runs. Discord needs the right to add reactions for it. [One table](../CONNECT-SERVICE.md#-and--on-a-message-pan-8485) says what each service shows.
- There are no buttons, no edited lines and no slash commands in either service. Anonymous admins and channels cannot ask, because they name no person.
- **Unverified live:** Telegram and Discord were fakes in the tests, with the bodies that their documentation shows. No message was sent to either service, and no real bot, group or server took part.

## State ownership

The tables are in `overdeck.db`, and `managed-bot-messenger-records.ts` alone writes them.

| State | Notes |
| --- | --- |
| `managed_bot_messengers` | One bot of a service: its version, its owner, the health of its receiver, the cursor and the lease of the process that receives. |
| `managed_bot_messenger_people` | Who linked their account. A list, and no access to a named bot. |
| `managed_bot_messenger_codes` | The SHA-256 of a code. It counts once: 15 minutes for the operator, a day for somebody else. |
| `managed_bot_messenger_places`, `managed_bot_messenger_roles` | The groups, servers, channels and roles that the setup offers. Nothing is allowed because of them. |
| `managed_bot_messenger_events` | The events that are done, so that a repeated one does nothing. |
| `managed_bot_messenger_roots` | To which thread a message of a group or channel belongs. |
| `managed_bot_messenger_posts` | Each part of each post. `sending` is stored before it goes out. |
| `managed_bot_messenger_history` | Every change with its operation id. |
| The token | `<home>/secrets/messengers/<provider>-<id>`, mode 0600 (`managed-bot-messenger-secrets.ts`). In no table, answer, log line or error. |
| The thread in the service | `<home>/integrations/<provider>-threads.json`, as for Slack (`chat-threads.ts`). |
| Who may ask a named bot | `managed_bot_grants` ([authority](authority.md)), with the principal `chat` and the id `<provider>/<bot id>/<person>`. |
| The turn, its deliveries, the message and the files | [Routes](routes.md) and [chats](chats.md). |

Rules the code keeps:

- **Stored before acknowledged.** An event counts as seen and the cursor moves in one transaction, after the message is stored. Telegram forgets an update only with the next request. Discord resumes a session after the last event that was done.
- **An event counts once.** The id of the message counts, also after a restart, a resume or a change of the process.
- **Old messages start nothing.** What is older than half an hour when it arrives is skipped and counted on the page.
- **One receiver.** A lease in the row names it. Another program with the same token is told apart (`other-receiver`), and Overdeck does not fight it.
- **A change names its version.** Else 409 `stale-version`. An operation id counts once.
- **What is one thread:**

| Service | Thread | Key |
| --- | --- | --- |
| Telegram | A topic of a forum or of a direct chat | `t<topic>`; `t1` is General |
| Telegram | A direct chat without topics | empty |
| Telegram | In a group without topics, a message to the bot and its replies | `m<message>` |
| Discord | A thread | `t<channel of the thread>` |
| Discord | A direct chat | empty |
| Discord | In a channel, a message to the bot and its replies | `m<message>` |

A direct chat and a group never have the same key, so files, approvals and history stay apart. A place in Discord is `<server>` or `<server>/<channel>`. The bot of a channel comes before the bot of its server, and a thread belongs to the channel it was opened in.

## Authorization

| Who | May |
| --- | --- |
| The operator in person | Check a token, connect, change the token, invite, take off, test, disconnect. Allow or deny each step. |
| Somebody on the list with a grant | Ask that bot where its route takes messages, go on in the thread, stop their own request. |
| Somebody with a Discord role that was given to a bot | The same at that bot, as long as they have the role. |
| Somebody on the list without a grant | Nothing starts. They read that they cannot ask this bot. |
| Everybody else | Nothing, and no answer. |
| `pan`, an agent, a linked computer, a connected app | Nothing of the setup. |

Each message passes these checks:

1. The service names the person, by id. A name in the text counts for nothing.
2. `mayWrite`: the person is on the list, or has a role with a grant. Discord is asked for the roles now, without a cache, and a message from a server needs a member of that server. Without an answer of Discord the message waits and nothing starts.
3. The person has a grant at the bot now (`routes-thread.ts`). It is asked again before the agent gets the message and before each post.
4. What anybody but the owner wrote waits in "To approve" (`approval-gate.ts`), and no model reads it before that. The chat gets one line that it waits. When the message goes on, the line is deleted (`MessengerApi.remove`, one try; Telegram refuses after 48 hours, Feishu and Lark after the limit of the company), and nothing is posted in its place (PAN-8484). Messages has no such call, so the line stays there. Nothing says that a bot works on it. The checks of step 2 and 3 run again when the operator approves.

**A step that waits for the operator** is said in a direct chat only, with one line when it waits and one when it is over. A Telegram group, a Discord channel or any other place that others read gets neither (PAN-8481).

**A role never acts itself.** The operator names it like a person, so the role has a grant with `view`, `request` and `reply`. Whoever has it gets a grant of their own when they write, with `parent_id` set to the one of the
role (`messengers-roles.ts`). It ends when Discord says that the role is gone, with the grant of the role, and by itself a day after the last look. Every 15 minutes the receiver looks again at those who have one. Somebody
whom the operator also names keeps their access without the role.

## When something goes wrong

| What you see | What happened | What to do |
| --- | --- | --- |
| `bad-token`, `token-refused` | The text is no token, or the service does not know it. | Copy it again, or make a new one. |
| 409 `webhook-set` when connecting | The service sends the messages to an address. Nothing was changed. | Confirm its host, or use another bot. |
| 409 `checked-other` when connecting | The token names another bot than the check showed. Nothing was changed. | Check again. |
| Health `webhook-set` or `other-receiver` | Another program took the messages later. | Stop it, or give the bot a new token. |
| Health `token-refused` | The token was revoked at the service, or its file is gone. | **New token**. People, routes and chats stay. |
| Health `offline` | The service was not reached. | Nothing. The pause between two tries grows to a minute. |
| A delivery `failed` with `too-large` | The service takes no file of this size. The thread has a line with its name. | Download it from the chat of the bot. |
| A delivery `unknown` | A post got no answer. | Look in the service. It is not sent again. |
| `not_on_the_list` in the log | A stranger wrote, or somebody without the role any more. | Invite them, or give a role to a bot. |
| `skipped` in the log | The message was too old, the bot may not look at its channel, or Overdeck failed on it 10 times. | Its writer sends it again. |
| Nothing arrives at all | A second dashboard on the home (`isPeerDashboard`) receives nothing. | Start the primary one. |

**To stop it,** disconnect the bot on its page. That ends the receiver, the routes behind it, every grant that came from there and what waits to be sent, stops the work, and deletes the token. What waits in "To approve" from there loses its words and files
([the order](localchat.md#disconnect)). To stop one named bot only,
disconnect its route.

## Code

| Part | File |
| --- | --- |
| Shapes | `packages/contracts/src/managed-bot-messengers.ts` |
| Stores | `src/lib/overdeck/managed-bot-messenger-records.ts`, `src/lib/overdeck/managed-bot-messenger-secrets.ts` |
| What both share: the list, the gate, the thread, the posts | `src/dashboard/server/services/managed-bots/messengers-door.ts` |
| The receivers: lease, health, pauses | `src/dashboard/server/services/managed-bots/messengers-adapter.ts`, started in `src/dashboard/server/main.ts` |
| `telegram` | `src/dashboard/server/services/managed-bots/messengers-telegram.ts`, `messengers-telegram-api.ts`, `messengers-telegram-text.ts` |
| `discord` | `src/dashboard/server/services/managed-bots/messengers-discord.ts`, `messengers-discord-gateway.ts`, `messengers-discord-api.ts`, `messengers-discord-text.ts`, `messengers-roles.ts` |
| Requests, with a limit in time and size | `src/dashboard/server/services/managed-bots/messengers-http.ts` |
| Check, connect, invite, test, disconnect | `src/dashboard/server/services/managed-bots/messengers-setup.ts` |
| `manage`: the page | `src/dashboard/frontend/src/components/bots/messengers-manage.tsx`, `messengers-form.tsx`, `managedBotMessengersApi.ts` |
| Routes | `src/dashboard/server/routes/managed-bots.ts` |

The clickable mockup is [managed-bots-messengers-mockup.html](../design/managed-bots-messengers-mockup.html).

## Test evidence

Run from the repository root, except where noted. All of them use temporary homes, made-up people, and fakes for the services and the agents.

| Item | Test | Proves |
| --- | --- | --- |
| telegram | `src/dashboard/server/services/managed-bots/__tests__/messengers-telegram.test.ts` | Two forum topics keep apart chats, also after a restart; a repeated update makes one item; an update is forgotten only after its message is stored; nobody outside the list is heard; a webhook stays until its host is confirmed, and when the token names another bot than the check showed; the token is nowhere; a disconnect ends everything; no blind second post; a file that is too large. |
| telegram, discord | `src/dashboard/server/services/managed-bots/__tests__/messengers-door.test.ts` | After a disconnect and a new connection of the same account, no further file, part or fixed text of the old one goes out; a new token stops nothing; `idle()` waits for a text that no caller waits for. |
| discord | `src/dashboard/server/services/managed-bots/__tests__/messengers-discord.test.ts` | A role gives the right to ask and nothing more; without the role the next request is refused, also in the same thread and at the approval; an event that comes again after a resume gives one answer; a direct chat and a server thread share no file, approval or history; the bot of a server and of a channel; a rate limit. |
| manage | `src/dashboard/frontend/src/components/bots/__tests__/messengers-manage.test.tsx` (from `src/dashboard/frontend`) | The page says that approval stays with the operator; disconnect and its words; a file that was too large in the chat, without a path; the check before the connect, which sends the account that was checked; the token in no cache and no address; the link, the test and the invitation. |
| manage | `src/dashboard/frontend/tests/pan-8195-bot-messengers.spec.ts` (Playwright, after `npm run build`) | The page in a browser against an isolated dashboard at 1280 and 390 px, from the keyboard, and offline. The answers that Telegram and Discord would give are made up. |
| reply | `src/dashboard/server/services/managed-bots/__tests__/routes-reply.test.ts` | The line in the thread and the delivery beside the chat for a file that is too large. |
