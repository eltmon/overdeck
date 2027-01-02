# Managed bot chats

How people work with a managed bot: a private Home, side chats, and what carries a message to the agent and its
answer back (PAN-8188). The profile of a bot is in [Managed bot identity](identity.md); who may ask and who may
approve is in [Managed bot authority](authority.md). What a bot promised in a chat and has not done yet is in
[Managed bot items](items.md), and an issue or a pull request that was sent to a bot is in [Managed bot work](work.md). User page:
[Chats with a managed bot](../../features/conversations.mdx#chats-with-a-managed-bot).

**A chat is not a conversation.** A chat (`mbc_…`) belongs to people and holds what they read. Behind it is at most one
Overdeck conversation at a time (`mbot-…`, or an adopted one), which works on one job of the bot. The conversation can be
replaced, and the chat stays the same.

**A requester is not an approver.** Whoever writes in a chat is a requester. Only the operator in person approves a
step. No text, @name, invitation, chat ownership, linked computer or parent agent changes that, and the chats have no
rule of their own: they ask `managedBotChatFor`, which asks `authority-admission.ts`, at each call.

## What exists and what does not

- Only Claude Code can run behind a chat (`canRunManagedBot`). Another harness fails with `agent-not-supported`, because
  Overdeck cannot hold it to the boundary of a bot.
- The driver passes the last words of a turn to the broker as one `reply`. Besides answering, a bot can read its skills and use the
  connected tools the operator allowed ([Managed bot memory, skills and tools](memory.md)).
- A [live trial](../../.pan/uat/pan-8445/claude-code.md) on Linux (2027-01-01) held the boundary of the file tools for one file of the Overdeck home. It also kept two chats of one bot apart, before and after a restart. No live linked computer
  and no real person of a team took part in a test.
- Letting people in and out has routes and no page. A teammate cannot read the bot directory, so the inbox page is for
  the operator.
- Search in the inbox finds names of chats, not text.
- Adopting works only for a bot on the same computer. An adopted Home changes to the agent of its bot at the next message.
- **Send now** reads the turn first, so an answer that is there is kept. If the turn ends in the moment between that look and
  the typing, the message opens the next turn, and the answer of the turn before stays in the transcript only.
- The rules that keep a bot in its folder are patterns. A name beside a permitted folder stays readable when it has `*`, `?`, `]` or
  `\` at the place where the permitted name has a character right beside that one in ASCII, such as `a?b` beside `a@b`.
- An answer of more than 32,000 characters is cut, and the message says so.
- Whoever runs the computer can open the conversation behind any chat there. That is the trust model of Overdeck.

## State ownership

All tables are in `overdeck.db` of the computer that keeps the bot's profile. They cannot be derived, so they are state.

| State | Owner | Notes |
| --- | --- | --- |
| `managed_bot_chats` | `src/lib/overdeck/managed-bot-chat-records.ts` | One Home per host, bot and person, and one side chat per host, bot, person and thread key. A unique index holds that. |
| `managed_bot_chat_members` | the same | Who is in a chat, the last message from before they came in, and how far they have read. |
| `managed_bot_chat_messages` | the same | The history and the queue: status, code, attempt and the mark of the delivery. |
| `managed_bot_chat_files` | the same | Name, type and size. The bytes are in `<OVERDECK_HOME>/managed-bot-files/<chat>/<file>` (`chats-files.ts`). |
| `managed_bot_host_stops` | the same | Stops that a linked computer has not confirmed. |
| The transcript | the harness | What the agent knows. People never read it through a chat. |
| Which chat is open | the address, `/bots?bot=<id>&chat=<id>` | The last chat of each bot is kept in the page only. |

Rules the store and the driver keep:

- **Stored before answered.** A 202 means that the message is in the database. An operation id counts once per host and bot;
  with other content it fails with `operation-reused`.
- **Opening starts nothing.** The first message files the job, stores the conversation and takes the message in one
  transaction, so two first messages at once start one session.
- **One delivery, one mark.** Each attempt puts a mark of its own into the text the agent gets. After a restart the transcript shows
  whether it arrived. It is sent again only when the session is stopped and the mark is not there; if nobody can
  tell, the message is `unknown` and only a person sends it again.
- **One turn at a time.** Messages go in order. Steering is a person's choice and never automatic. A look at a chat and a
  steer never run together.
- **An answer belongs to its messages.** `answer_id` names the answer a message got; the order in the chat does not say it.
  Only messages of one turn share an answer, also when it comes from a linked computer.
- **The agent changes between two turns.** A Home follows its bot; a side chat keeps its agent. Another model of the same
  harness resumes the session. Otherwise a new job starts for the same owner with the rights the owner has now, and the new
  session is told only what everybody in the chat may read.
- **Not stopped is not over.** When an agent cannot be stopped, the request fails with `stop-failed` and the message stays with
  the agent. Nobody is let in, and no chat is closed, over a session that may still run.
- **A Home does not outlast its project.** Whoever may not work on the project of their Home any more gets a new Home at the next
  opening. The old one becomes a side chat, which stays closed to them until they may work on that project again.
- **Newcomers read what comes after them.** An invitation replaces the session, so a question to the bot cannot bring the
  earlier part back. The new session cannot read the transcript of the old one, nor any other in the same folder
  (`buildDelegatedIsolationPolicy`). A Home takes nobody in.
- **Changes name a revision.** Rename, close and reopen fail with `changed` when somebody was faster.
- **`/clear`, a fork and a handoff** keep the job, the fence and the bare start of the session.

## A bot on a linked computer

The queue, the access checks and the history stay here. `chats-away.ts` sends one message with its attempt number to
`POST /api/machines/work/bot-turns`; `chats-host.ts` over there stores it, keeps a hidden copy of the bot, and runs the same
driver for it. The other side keeps each attempt once, so after a lost answer it is only asked about again.

- While the computer is away nothing has left, so **Cancel** is final.
- A stop is a row that goes before everything else of the chat. The other side remembers the messages it names and never
  runs them, also when they arrive after the stop.
- Only the operator's credential of a linked computer comes in. Which computer it is comes from that credential, and all
  ids over there are made from it, so no computer reaches the bots or chats of another one.
- When a chat is emptied because a post of a room was deleted, the copy over there is deleted too, after the stop ([Deleting](rooms.md#deleting)).
- A computer with an older Overdeck gives `host-too-old`.

## Authorization

| Caller | Read and write in a chat | Let in, rename, close | Adopt | Approve a step |
| --- | --- | --- | --- | --- |
| Operator in person | their own chats, and those they were let into | their own | yes | yes, with `approve` |
| Internal token (CLI, agents that are not isolated) | as the operator | as the operator | no | no |
| Teammate, chat person, connected bot, linked computer | with a live grant and as a member of the chat | their own | no | no |
| Session of a managed bot | no | no | no | no |

Whoever is not in the chat, has lost the access or may not work on its project gets the 404 of a chat that does not exist. When
the owner of the chat loses the access, the turn stops and no answer comes. When a guest loses it or is taken out, their
waiting messages fail with `author-left`; one the bot already works on is finished for the others in the chat. The conversation behind a chat opens for the operator only
(`src/dashboard/server/managed-bot-chat-fence.ts`), for the request gate, the lists of conversations, `/ws/rpc` with its terminals, and the
palette search. Whoever followed a conversation while it was adopted is cut off at its next output.

**Files** always come back as a download with `nosniff`. Only their author can send them, and only somebody who may read the
message can fetch them. A bot reads copies in the attachment folder of its session, never `managed-bot-files/`.

**What is not logged.** Telemetry sees route templates. Errors and receipts hold ids and fixed codes, never the text of a
message, the name of a file or a credential.

## Recovery

| State | What happened | What goes on |
| --- | --- | --- |
| `waiting`, `host-offline` | The computer is away. | By itself when it is back. |
| `waiting`, `quota` | The account is at its limit. | By itself when the limit resets; checked every minute. |
| `waiting`, `bot-unavailable` | The bot is paused. | By itself after **Resume**. |
| `failed`, `not-delivered` or `start-failed` | Three tries, 5 and 30 seconds apart. | **Send again**. |
| `failed`, `session-lost` | The transcript or the conversation is gone. | **Send again** starts a new session, which gets the history. |
| `failed`, `session-ended` | The agent ended three times during the turn. | Look at the conversation, then **Send again**. |
| `failed`, `author-left` | A guest wrote it, who has no access or is not in the chat any more. | Nobody. The owner can write it again as their own. |
| `stop-failed` | The agent did not stop. | **Stop** again. Until then its answer still comes. |
| `unknown`, `cannot-tell` | It may have arrived. | A person decides: **Send again** or **Cancel**. |

To stop a bot: **Stop** ends one turn, **Pause** holds every chat, taking away a grant ends the work of one person, and
**Archive** retires the bot. The driver runs in the primary dashboard only. A peer dashboard stores messages and leaves
them alone.

## Code

| Part | File |
| --- | --- |
| Shapes and limits | `packages/contracts/src/managed-bot-chats.ts` |
| Store | `src/lib/overdeck/managed-bot-chat-records.ts` |
| Who has which chat; send, invite, adopt | `src/dashboard/server/services/managed-bots/chats-binding.ts` |
| Driver: deliver, answer, steer, stop, recover | `chats-resume.ts` in the same folder |
| Files | `chats-files.ts` |
| Linked computers: this side, the other side | `chats-away.ts`, `chats-host.ts` |
| Routes | `src/dashboard/server/routes/managed-bots.ts` |
| Inbox and one chat | `src/dashboard/frontend/src/components/bots/chats-inbox.tsx`, `chats-thread.tsx`, `managedBotChatsApi.ts` |
| Rows in the left column | `chats-home-rows.tsx`, shown by `CommandDeck/ConversationList.tsx` |
| Ask a bot, Save as bot | `chats-ask.tsx`, `chats-save.tsx`, in the menu of a conversation (`chat/header/ConversationHeaderMenu.tsx`) |

The clickable mockup is [managed-bots-chats-mockup.html](../design/managed-bots-chats-mockup.html).

## Test evidence

Run from the repository root, except where noted. All of them use temporary homes, made-up people and fake sessions. No live
provider and no real computer takes part.

| Item | Test | Proves |
| --- | --- | --- |
| binding | `src/dashboard/server/services/managed-bots/__tests__/chats-binding.test.ts` | Two first messages at once make one Home and one session; the histories of two jobs stay apart after a restart; adopting keeps owner, name and transcript; another member and a connected bot get neither transcript nor file; a newcomer reads nothing from before; a Home whose project is gone makes room for another; a revoke closes the chat. |
| resume | `src/dashboard/server/services/managed-bots/__tests__/chats-resume.test.ts` | A Home goes on after another agent was chosen, with the same history and rights; a restart in the middle of a turn gives one answer in the thread that asked; steer, stop, a stop that fails, cancel, quota, pause and every recovery above; an answer that was ready before **Send now** is kept; what a guest without access wrote does not go out. |
| inbox | `src/dashboard/server/services/managed-bots/__tests__/chats-away.test.ts` | Between two homes with a fake link: a message waits while the computer is away and is delivered once; a stopped or cancelled one never runs; lost answers and restarts of either side change nothing; each turn there brings its own answer, once. |
| binding | `src/dashboard/server/__tests__/ws-rpc-managed-bots.test.ts` | Over `/ws/rpc`, only the operator reads the messages or the terminal of such a session, also when somebody followed it before it was adopted. |
| resume | `src/lib/agent-isolation/__tests__/claude-settings.test.ts` | In the generated settings, a bot can read no transcript in its folder: not the operator's, not another person's, not the one an invitation replaced. |
| inbox | `src/dashboard/frontend/src/components/bots/__tests__/chats-inbox.test.tsx` (from `src/dashboard/frontend`) | Keyboard, the last chat after a switch of bots, close and reopen with the history, pending and cancel, one send for two tries, a draft that outlives the page, files and their limit, where the keyboard goes, empty and error states, Ask a bot and Save as bot. |
| inbox | `src/dashboard/frontend/tests/pan-8188-managed-bot-chats.spec.ts` (Playwright, after `npm run build`) | The same in a browser against an isolated dashboard at 1280 and 390 px, from the keyboard, and offline. |
