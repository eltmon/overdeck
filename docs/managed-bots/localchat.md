# Feishu, Lark and Messages for managed bots

How the named bots work in Feishu, in Lark and in Messages on a Mac (PAN-8196). Everything that these share with Telegram and Discord is in [Telegram and Discord for managed bots](messengers.md): the
list of people, the codes, the approval gate, the threads, the posts and the setup. Which named bot gets a message, and when an answer goes out, is in [Managed bot routes](routes.md). User page:
[Let people ask it from Feishu, Lark or Messages](../../configuration/bots.mdx#let-people-ask-it-from-feishu-lark-or-messages).

**A requester is not an approver.** Somebody on the list of a connection can ask, read and get an answer, once the operator gave them a bot. Only the operator, with their own sign-in to the dashboard and the
`approve` right, allows a sensitive step. Nothing that is written in one of these services settles one, also not by the operator in their own chat. No grant is derived from a text, the owner of a task, a
schedule, a relay or a parent agent.

**Unverified live.** The tests use fakes with the bodies that the documentation of Feishu and Lark shows, and a made-up database of Messages with a made-up `osascript`. No real company, app, Mac or Apple account took part.
Apple documents neither the tables of Messages nor the answers of its scripts, so that part is the least certain. The page says so (`LIVE_EVIDENCE` in `localchat-health.tsx`). Put the evidence there only after a
Mac whose owner agreed, or a company that is there for tests, showed a message, a file, an answer and a disconnect.

## One computer

A connection belongs to the computer on which the operator made it (`host_id`). A receiver on another one, for example with a copied `overdeck.db`, receives nothing and sets the health `host-missing`. The setup sends no test from there
either (409 `host-missing`). Nothing moves by itself. **Reconnect on this computer** asks for the app secret or the yes again, and only that changes the host. In Messages a new Mac starts at its newest message, because the numbers of the rows are those of one Mac. What was sent without a receipt is still known by its words. If the old computer still runs, the operator disconnects it there first:
Feishu and Lark give each event to only one of the open connections of an app.

**A limit:** the computer is known by `<home>/environment-id.json`. Whoever copies the whole home copies that too, so both count as the same computer, and both receive. Run only one of them. Messages notices it in part, because it
also looks at the Apple account and at whether the computer is a Mac.

## Feishu and Lark

Two adapters with the same code (`larkManagedBotLocalchat`), each with its own host, table rows, thread file and app. An app of one does not exist in the other.

- **Transport.** Overdeck asks the service for the address of a WebSocket and opens it. The frames are protobuf, and `localchat-lark-socket.ts` reads and writes the few fields it needs without a library. No public address is needed.
- **Identity.** Before each connection the service names the bot and its company (`tenant`). When one differs from what the operator confirmed, the health is `account-changed` and nothing is received.
- **An event is answered with 200 only after its message is stored,** else with 500, and the service brings it again, five times at most. The id of the message counts, because the same message can come with another event.
- **What is one thread:** a direct chat as a whole. In a group, a message to the bot with everything that is said under it (`m<first message>`).
- **Posts have a `uuid`.** The service makes no second post with the same one within an hour. So a post without an answer goes out once more at once, and is `unknown` after that.
- **Reactions:** a message for a bot gets `GLANCE` when Overdeck has it, because there are no eyes, and `THUMBSUP` when the turn of the bot runs. Messages shows nothing. [One table](../CONNECT-SERVICE.md#-and--on-a-message-pan-8485) says what each service shows.

What does not work: apps from the store (only apps that a company made itself), the caption of a file, pictures inside a text (they become links), cards with buttons, and edited messages. The names of people need the permission
`contact:user.base:readonly`; without it their id stands there.

## Messages

Overdeck reads `~/Library/Messages/chat.db` and sends with `osascript`, as the user who is signed in on the Mac. The script goes in on stdin, so no text is in the process list.

| | `self` | `separate` |
| --- | --- | --- |
| The account of the Mac | The operator's own | One for the bot alone |
| Who can ask | The operator, in the chat with themselves | Whoever was invited |
| What is a request | A message of the own account that Overdeck did not send | A message of somebody else |

- **Consent.** The place of a token takes `consent:self` or `consent:separate`, the yes of the operator in Overdeck. macOS asks for Full Disk Access and Automation by itself. Without one of them the health is `permission-missing`.
- **No echo.** Each send is stored before it goes out, with a hash of its words, and is matched with the message that Messages stores for it within 10 minutes, the newest send first. The price: when a send got no receipt, the same words that the operator writes by hand in the chat with themselves within these 10 minutes start nothing. A message of the own account that could be an open send waits until that is clear. What nobody can tell apart is skipped and counted, and starts nothing.
- **Only linked chats.** Overdeck reads ids and chats of new messages, and words only in a chat in which somebody sent a code. While a code is open, it also looks for that code in other chats, and keeps nothing else of them. What came before the connection is never read.
- **Only iMessage.** The sender of an SMS can be made up.
- **The recipients are checked before each send.** The people of the chat must be those of the day of the code. Else the chat is unlinked and nothing goes there.
- **The account and both permissions are checked** every 30 seconds and before each send. Another account is `account-changed`.
- **Files** come in only from the `Attachments` folder of Messages, as plain files of 5 MB at most, and not through a link. A file that goes out is copied to `Attachments/overdeck/`, because Messages may read there, and deleted after a day. Overdeck looks for old ones when it starts and every hour; one that cannot be deleted is `staged_not_deleted` in the log, and stops neither the others nor a send.
- **Another computer** answers 409 `unsupported-host` with the linked Macs (`macs`). They are asked for their platform at that moment, so a Mac that is off is not named.

## State ownership

`managed-bot-messenger-records.ts` and `managed-bot-localchat-records.ts` alone write these tables of `overdeck.db`. The others are in [messengers.md](messengers.md#state-ownership).

| State | Notes |
| --- | --- |
| `managed_bot_messengers.host_id`, `host_label` | The computer that receives. |
| `managed_bot_messenger_bindings` | The company or Apple account, the id of the bot as a writer, and the mode in Messages. |
| `managed_bot_messenger_chats` | Messages only: the linked chats and who was in them. |
| `managed_bot_messenger_sends` | Messages only: what Overdeck sent, as a hash, and the id that Messages gave it. |
| The app id and secret, or the yes | `<home>/secrets/messengers/<provider>-<id>`, mode 0600. In no table, answer, log line or error. The [Session Vault](../VAULT-SERVICE.md) keeps transcripts and no credentials, so it is not used. |

## Disconnect

For all five services. Step 1 comes first. Steps 2 to 4 run independently: none waits for the success of another, so a secret that cannot be deleted leaves no words behind and no work running. The request still fails with that error, and
a repeat of it does again what failed.

1. In one transaction: the connection is off, its list, codes, chats and sends are gone, the routes behind it end with their grants, and turns and posts that did not begin lose their words (`blockManagedBotRouteDeliveries`).
2. The receiver stops, and the secret is deleted.
3. What waits in "To approve" from there, or is being sent at that moment, is purged (`forgetMessengerAccount` of `messengers-door.ts`): the words, the quote, the message as the service brought it and its files. Who wrote, where and when stays for 30 days, with the status `disconnected`. An [automatic approval](../DASHBOARD-ARCHITECTURE.md) for somebody of this account ends too. This works also on a dashboard that runs no receiver. A message that arrives in the same moment is not stored, and the log says `disconnected`.
4. The bots stop what they still do for its people. Their chats stay.

A new connection of the same account starts with an empty list. A message carries the time of its connection (`connectedAtMs`), so one that came through the old one is refused even if it is still somewhere.

## Authorization

| Who | May |
| --- | --- |
| The operator in person | Check, connect, reconnect on another computer, invite, test, disconnect. Allow or deny each step. |
| Somebody on the list with a grant | Ask that bot where its route takes messages, go on in the thread, stop their own request. |
| Somebody on the list without a grant | Nothing starts. They read that they cannot ask this bot. |
| Everybody else | Nothing, and no answer. |
| `pan`, an agent, a linked computer, a connected app | Nothing of the setup. |

What anybody but the operator wrote waits in "To approve" before a model reads it, and the list, the grant and the connection are checked again when the operator approves.

## When something goes wrong

| What you see | What happened | What to do |
| --- | --- | --- |
| 409 `missing-permission` in the check | The app lacks a permission, or macOS did not allow it. | Add the one that the text names, and publish a version of the app. On a Mac: System Settings. |
| 409 `unsupported-host` | Messages on a computer that is no Mac. | Connect it on one of the Macs in the answer. |
| 409 `checked-other` when connecting | The app or the Mac names another account than the check showed. Nothing was changed. | Check again. |
| 409 `other-account` | The account or the mode differs from the connection that gets a new yes. | Disconnect it, and connect it again. |
| Health `host-missing` | Another computer receives for it. | **Reconnect on this computer**. |
| Health `account-changed` | The service names another account. | Go back to it, or disconnect and connect again. |
| Health `permission-missing` | A permission was taken back. | Give it again. Overdeck looks every 5 minutes. |
| Events are missing in Feishu or Lark | Another program is connected with the same app. | Use an app for Overdeck alone. |
| `recipients_changed` in the log | Somebody joined or left a chat in Messages. | Send a new code there. |

**To stop it,** disconnect it on its page. To stop one named bot only, disconnect its route.

## Code

| Part | File |
| --- | --- |
| Shapes | `packages/contracts/src/managed-bot-messengers.ts` |
| Stores | `src/lib/overdeck/managed-bot-messenger-records.ts`, `src/lib/overdeck/managed-bot-localchat-records.ts`, `src/lib/overdeck/managed-bot-messenger-secrets.ts` |
| `lark` | `src/dashboard/server/services/managed-bots/localchat-lark.ts`, `localchat-lark-api.ts`, `localchat-lark-socket.ts`, `localchat-lark-text.ts` |
| `messages` | `src/dashboard/server/services/managed-bots/localchat-messages.ts`, `localchat-messages-db.ts` |
| The linked Macs | `listLinkedMacs` in `src/dashboard/server/routes/fleet-awareness.ts` |
| Setup, test, disconnect | `src/dashboard/server/services/managed-bots/messengers-setup.ts` |
| The purge | `src/dashboard/server/services/approval-gate.ts`, `src/lib/overdeck/foreign-message-records.ts`, `src/lib/overdeck/managed-bot-route-deliveries.ts` |
| `health`: the page | `src/dashboard/frontend/src/components/bots/localchat-health.tsx`, in `messengers-manage.tsx` and `messengers-form.tsx`; `BotConnectDialog.tsx` leads there |

The clickable mockup is [managed-bots-localchat-mockup.html](../design/managed-bots-localchat-mockup.html).

## Test evidence

All of them use temporary homes, made-up people, and fakes for the services, macOS and the agents.

| Item | Test | Proves |
| --- | --- | --- |
| lark | `src/dashboard/server/services/managed-bots/__tests__/localchat-lark.test.ts` | Feishu and Lark share no thread; an event of another service, company or app is refused; an event counts once over a reconnect and is answered only after it is stored; a stranger who quotes somebody starts nothing; a disconnect ends the socket and deletes the secret; an old request does not pass through a new connection; another computer receives nothing; the groups of every page, five at most; no timer after a ping that could not be sent; a reply to an answer that stands alone goes on in its chat. |
| messages | `src/dashboard/server/services/managed-bots/__tests__/localchat-messages.test.ts` | A file and the next message reach the same chat; no echo starts a turn, also after a restart; a lost permission or another account stops everything; another computer names the linked Macs; words of other chats are read into nothing; the recipients; a file that went out is deleted after a day without another send; the same words can be sent again after one without a receipt; another Mac starts at its newest message; a Mac that changed its account after the check is not connected; the purge: after a disconnect the words of a waiting message are in no table. |
| disconnect | `src/dashboard/server/services/managed-bots/__tests__/messengers-disconnect.test.ts` | For all five services: words and files go without a registered door; what is being sent does not come back; a message that arrives in the same moment is not stored; a secret that cannot be deleted stops nothing else, and a repeat succeeds. |
| connection | `src/dashboard/server/services/managed-bots/__tests__/messengers-door.test.ts` | What goes out belongs to the connection it was made for. |
| health | `src/dashboard/frontend/src/components/bots/__tests__/localchat-health.test.tsx` (from `src/dashboard/frontend`) | Another computer shows a reconnect and nothing moves before the yes; the test names who got it and from which computer; a new connection of the same account starts with nobody; the consent; the linked Macs; another account than the checked one asks for a new check. |
| health | `src/dashboard/frontend/tests/pan-8196-localchat.spec.ts` (Playwright, after `npm run build`) | The page in a browser against an isolated dashboard at 1280 and 390 px, from the keyboard, and offline. The answers of Lark and macOS are made up. |
