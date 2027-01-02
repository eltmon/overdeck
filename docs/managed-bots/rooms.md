# Managed bot rooms

How named people use a managed bot, how bots ask each other, and how both meet in a room, on one computer or over linked ones
(PAN-8198). The profile of a bot is in [Managed bot identity](identity.md), its chats are in [Managed bot chats](chats.md), and who may ask
and who may approve is in [Managed bot authority](authority.md). User pages:
[Share a bot with named people](../../configuration/shared-sessions.mdx#share-a-bot-with-named-people) and
[Rooms across machines](../../configuration/linked-machines.mdx#rooms-across-machines).

**A requester is not an approver.** A requester is whoever wrote the post, the question or the shared work. Their text is input. An approver is the
operator of the computer that keeps the bot, in person. A role, a room, a linked computer, a connection, a bot on the way, a parent job and the time of a
post give nobody that right.

**The grant is the one authority.** `authority-admission.ts` asks for the live grant of the caller at each step. A membership makes and ends such a
grant. A connection and a room only carry a request or make it narrower.

## What exists and what does not

- Three parts: **membership** (who uses a bot), **handoff** (one bot, or a room, asks a bot) and **room** (people and bots in one conversation).
- Linked computers talk over the encrypted channel between them (`linkFetch`), not over the share service of `configuration/shared-sessions.mdx`.
  A share relay carries nothing of a room, and a relay identity gives no right.
- An external A2A agent cannot be in a room, read one or list the bots of a computer. A published bot answers its caller only ([Serving agents](../agent-fleets/serve.md)).
- A connected client (OAuth) keeps its file tasks and sees no room.
- A teammate has the routes and no page. The page is for the operator of a computer, also for rooms and bots of linked computers.
- Shared work (`/api/managed-bots/:id/shared`) has routes and no page of its own. A room is the page for working together.
- A post goes out later once. A repeated one is a rule of the bot ([Managed bot automation](automation.md)).
- A bot of a linked computer is asked with the access of the operator who runs the room, whoever wrote the post. That computer hears the name of the writer, as a name only.
- Whoever runs the computer of a room can read its database, also direct posts. The page does not show them.
- No live pair of computers and no real person of a team took part in a test. In a [live trial](../../.pan/uat/pan-8445/claude-code.md) (2027-01-01), a running bot was told to ask another one on the same computer. It used `ask_bot` once and got the answer.
  That it does so without being told is unverified.

## State ownership

All tables are in `overdeck.db` and cannot be derived. Each store module is the only one that writes its tables.
The one exception is a deletion: `managed-bot-delete-records.ts` empties rows of all of them in one transaction.

| State | Owner | Kept on |
| --- | --- | --- |
| `managed_bot_invites`, `managed_bot_members`, `managed_bot_shared_chats` | `src/lib/overdeck/managed-bot-member-records.ts` | the computer of the bot. Of a code only its SHA-256. |
| `managed_bot_handoffs`, `managed_bot_handoff_events` (append-only) | `src/lib/overdeck/managed-bot-handoff-records.ts` | both computers, `out` at the one that asks and `in` at the one that works |
| `managed_bot_peers` | the same | the computer of each bot, its own side only |
| `managed_bot_rooms`, `managed_bot_room_members`, `managed_bot_room_posts`, `managed_bot_room_runs` | `src/lib/overdeck/managed-bot-room-records.ts` | the computer where the room was made |
| The grant behind a membership | `managed_bot_grants` ([authority](authority.md)) | the computer of the bot |
| The chat in which a bot works on a request | `managed_bot_chats` ([chats](chats.md)) | the computer of the bot |
| Files of a room | the files of the chats | the computer of the room; a request takes a copy along |
| `managed_bot_deletions`: which copy still has to be deleted, without a word of it | `src/lib/overdeck/managed-bot-delete-records.ts` | the computer where something was deleted |
| What became of a post | nobody; derived | from its runs and their requests, at each look |
| The bots that linked computers share | a cache in `rooms-membership.ts` | replaced by the next answer of that computer |

Rules the stores and drivers keep:

- **Stored before the answer.** A repeated operation id gives the first result. With other content it fails with `operation-reused`. A change names the revision it was made from, and an old one fails with `stale-revision`.
- **Nothing leaves before a yes.** The other computer first hears who asks whom, with which limits and through which bots, and no word of the text. A circle, a fifth step, another
  `MANAGED_BOT_HANDOFF_VERSION` and a file that nobody allowed end there.
- **The smaller limit counts.** Projects, skills, files and money of a request are what every computer on its way allows.
- **The money of a request is for all its turns.** A bot that asked another one needs a second turn to read the answer, and both count (`managedBotHandoffLeftUsd`). At the limit the running turn stops, no new
  one starts, and the request fails with `budget-stopped`. Another bot that it asks may cost what is left at that moment, each one for itself, so a request that goes on can cost more in all. Workers
  count toward the budget of the bot and not toward this limit, because the operator allows each of them.
- **`unknown` is not sent again blindly.** A request goes out again, with the same id and at most three times, only after the other computer said that it does not have it. One that never left is given up after 24 hours.
- **The first asker stays.** The correlation id and the origin go through every step and every reply, for people to read. They give no right.
- **A name never becomes a guess.** `managedBotRoomMentions` runs in the composer and on the server. A name of two members is refused with `ambiguous-name`, and nothing is kept. An unknown name asks nobody. A reply of a bot names nobody.
- **A post has its place from when it is posted.** A later post gets a new `seq` when it goes out. Who came in meanwhile reads it, it is the newest in the room, and its bot gets what the thread said until then.
- **A time does not freeze a right.** A later post keeps the ids of its members. When it is due, each of them must still be in the room, and the writer too. Somebody who was taken out and came back has a new id.
- **A stop is open until it is confirmed.** `cancel` is `asked` and then `confirmed`. A stop that arrives before its request holds as well.
- **A deleted post keeps an empty row.** Its thread needs it, and the `seq` of the newest one must not be given again. One that never went out has the code `not-posted`, and nobody sees it.
- **What is over stays as it is.** So an answer that comes after the deletion is dropped, and `deliver` sends nothing of a request that was deleted while it waited.
- **Nothing that looks like a credential crosses.** Such a text or reply is not sent (`holds-a-secret`). Events, errors and telemetry hold no text of a post.

## Authorization

| Who | Membership | Handoff | Room |
| --- | --- | --- | --- |
| The operator in person | Invite, change, pause, take out. | Connect bots, ask, stop. | Make, change and close. Write, and stop everything in it. Delete a post they can read, and a closed room. |
| `pan` in the operator's shell, the internal token | Use as the operator. | Ask and stop as the operator. | Write and stop as the operator. Not change who is in, and delete nothing. |
| A member with a live grant | Read shared work, start it, answer, stop. | Ask through that bot, when its operator connected it. Read and stop their own requests. | With `member`: write, and stop what their posts started. Delete their own posts. |
| A viewer | Read shared work. | Nothing. | Read. Delete their own earlier posts. |
| The operator of a linked computer | The same as a member or viewer, after an invitation. | Its computer hands requests over and hears their state. | The same as a member or viewer, through their own computer. |
| The session of a bot | Nothing. | `ask_bot`, to bots its operator connected, with the rights of its job. | Nothing. It answers a post, and posts none. |
| Everybody else | The answer for what does not exist. | The same. | The same. |

No row approves a step. Being in a room is asked for by the room, and the grant at the bot by its computer, for every post.

The access is asked again when a request arrives, before the work starts, at each step of the bot, before the reply goes back, and when a later post is due. Taking a person out of a bot, taking
one out of a room, unlinking a computer and archiving a bot therefore hold at once, also for a computer that was away meanwhile.

Who deletes something is decided by the credential, before anything goes to another computer (`mayDelete` and `removeRoom` in `rooms-posts.ts`):

| Credential | One post | A closed room |
| --- | --- | --- |
| `root-session`, `device`, `phone` with `administer`, on the computer of the room | Each post they can read. A direct post of others is not one of them. | Yes, with everything in it, also direct posts they cannot read. |
| `member` in the room, also as a viewer, also in a closed room | Their own. | No |
| `machine` of the operator of a linked computer, in the room | Their own. That operator asks in person at their own computer. | No. It is never passed on to the computer of a room. |
| `internal-token` (`pan`), `token`, `connector`, `machine` of an agent, the session of a bot | None. There is no MCP tool and no `pan` verb for it. | No |

Who sees what in a room:

- People read what was posted after they came in, also when it was written before that.
- A direct post is for its writer and the members it names, and so are its answers. The operator of the room can stop its work without reading it.
- A bot gets the post and the posts before it in that thread that it could read, at most 8,000 characters.
- Only the operator of the room sees a code such as `needs-you`. Others see that the bot works (`OPEN_CODES`). Nobody reads in a room which step waits or how it was decided.

## Deleting

Where the words of a post are, and what a deletion does with each copy. The rows from "The request at the bot" on are at the computer of the bot, here or linked:

| Copy | Where | What happens to it |
| --- | --- | --- |
| The post | `managed_bot_room_posts` | emptied |
| Its files | `managed_bot_chat_files`, `<OVERDECK_HOME>/managed-bot-files/<room>/` | deleted |
| Its requests, and what the bot asked others for them | `managed_bot_handoffs`, `out` | called off and emptied, with the answers |
| Later requests of the thread, which quote it | `managed_bot_handoffs`, `out` | the text becomes their own post |
| The request at the bot | `managed_bot_handoffs`, `in` | emptied |
| The side chat of that request | `managed_bot_chats`, `_members`, `_messages`, `_files`, its folder, `managed_bot_host_contexts` | closed and emptied; nobody is in it any more |
| The jobs of that chat | `managed_bot_jobs`, `managed_bot_notes` | emptied, notes deleted |
| The sessions of that chat | `conversation_scheduled_messages`, `conversation_bookmarks`, `message_origins`, `favorites`, `conversation-attachments/<name>/` | deleted |
| Their titles and AI summaries | `conversations.title`, `discovered_sessions` with its tags, files and embeddings | `Deleted post`, emptied |
| The previews of their messages | `transcript_outline`, `transcript_facts`, `transcript_index` | deleted |
| What their hooks reported: the file or the search of a tool call, a question | `events`, the types in `QUOTING_EVENTS` | deleted |
| The same in the folder of the agent, and copies of messages it got | `<OVERDECK_HOME>/agents/<session>/`: `activity.jsonl`, `pending-events.jsonl*`, `mail/` | deleted; `sessions.json` stays |

- **A closed room** goes as a whole (`deleteManagedBotRoom`): first its folder, then in one transaction its posts, runs, members, files and the room itself. Its requests stay as empty rows, and there is one ask for
  each of them, which goes on without the room. An open room gives 409 `room-open`. The answer names the linked computers that were asked, also those where only the agent of a bot of this computer works.
- **The order.** Files go first, then the rows in one transaction. Then `rooms-delete.ts` works off `managed_bot_deletions`, one ask for each copy at a bot: it ends the work, deletes the files and empties the
  chat. Each step can be done again. An agent that cannot be stopped keeps the ask open (`stop-failed`), and the next tries are after 5 s, 15 s, 60 s and then every 15 minutes.
- **A linked computer** is asked through one of two doors, which only the operator of a linked computer reaches, not an agent there:
  `POST /api/machines/work/bot-handoffs/:id/delete` for a request it got, and `POST /api/machines/work/bot-turns/delete` for the thread of an agent that works there for a bot of this computer. The second one
  waits until that computer has taken the stop (`managed_bot_host_stops`), so that a message on its way cannot run later. Both find the copy by the computer that asks, so nobody reaches what
  another one sent. They do not ask for the grant, because a copy has to go also after the access ended. They answer 200 also for what is not there.
- **A request that arrives after its deletion** finds a cancelled row without words, and nothing of it is kept. Taking a request in and deleting it share one queue (`inTurn`).
- **Done means that one computer.** What its bot asked a third computer is asked for from there, with rows of its own `managed_bot_deletions`.
- **An older Overdeck** does not know the doors (`host-too-old`). `MANAGED_BOT_HANDOFF_VERSION` stays 1, and the ask goes out again until that computer is updated.
- **Unlinking** sets the open asks for that computer to `gone`. They are never sent again, also not after linking again.
- **A later request of the thread** loses the quote here at once. Nobody called its work off, so its copy at the bot is deleted when that is over.
- **The sessions are hidden** by `conversations.content_deleted_at`: no list, search or count of the page Conversations has them, and neither the next scan, the enrichment nor the outline writes their
  words again. Their cost stays in the sums.
- **A late hook** of the stopped agent brings nothing back. The heartbeat door drops every event of a hidden session, and the events and the folder are cleaned one second after the session was hidden
  (`pauseForLateHooks`), when what came before is written.
- **One ask has one cause.** When a later request quoted two posts and both are deleted, its copy is asked for once, and only the line of the first post names a computer that has not confirmed.
- **No project memory** is made from a session that answers a request (`conversation-identity.ts`), because nobody would find that copy again.
- **What stays:** the transcript of the agent and its search index in the database of `conversation-embeddings-db.ts`, what a model provider has, what a bot made of the post (notes, tasks, messages it sent),
  and a record without words: ids, names, times, costs, `managed_bot_handoff_events`, receipts. SQLite may also keep old bytes in free pages of its file until it uses them again.

## Limits

| What | Limit |
| --- | --- |
| Invitation | 72 hours, at most 7 days; one person, used once |
| Steps from bot to bot | 4 |
| Files of a request | 4 |
| Name of a room / one post | 80 / 16,000 characters |
| Members of a room | 40 |
| Bots one post asks | 8 |
| A later post | within a year; given up when it is more than 24 hours late (`missed`) |

## Recovery

- **A computer was away.** Requests that had not left go out. For one that may have arrived, the driver asks for its state. Nobody has to do anything.
- **The dashboard stopped.** Everything due is in the tables. The drivers look every 2 seconds and go on. A request of a room that was kept and not yet noted at its post is found again by the post and the bot. A second dashboard on the same home (`isPeerDashboard`) runs none.
- **Unlinked by mistake.** Linking again brings nothing back, on purpose. Invite the person again and take the members in again.
- **A code was lost.** Inviting the same person again gives a new code, and the old one stops to count.
- **A deletion is not confirmed.** The thread names the computer; for a deleted room the rows of `managed_bot_deletions` are all there is. The ask is kept and tried again until that computer confirms it or is unlinked, also after a restart. Nobody has to do anything.
- **A stop is never confirmed.** The work may go on there. Its operator stops it on that computer.

To stop everything: close the room, take the person out, or pause or archive the bot.

## Code

| Part | File |
| --- | --- |
| Shapes, limits, `managedBotRoomMentions` | `packages/contracts/src/managed-bot-rooms.ts` |
| `membership` | `src/dashboard/server/services/managed-bots/rooms-membership.ts`; `endManagedBotSharingWith` in `rooms-unlink.ts` beside it is called when a link ends (`routes/machines.ts`) |
| `handoff`: both ends, the driver | `src/dashboard/server/services/managed-bots/rooms-handoff.ts` |
| `room`: posts, threads, later posts, stops | `src/dashboard/server/services/managed-bots/rooms-posts.ts` |
| Deletions: every copy, the asks | `src/dashboard/server/services/managed-bots/rooms-delete.ts`; who may is in `rooms-posts.ts` |
| Threads | `displayRootOf` in `src/lib/overdeck/conversation-groups.ts` |
| Routes | `src/dashboard/server/routes/managed-bots.ts`; the fences are `team-member-fence.ts`, `link-fence.ts` and `isolated-agent-fence.ts` in `src/dashboard/server/` |
| Drivers | started in `src/dashboard/server/main.ts` |
| MCP tools of a bot's session | `ask_bot`, `read_bot_questions` in `src/lib/mcp/tools-bot-tasks.ts` |
| Pages | `rooms-list.tsx`, `rooms-room.tsx`, `rooms-members.tsx`, `rooms-people.tsx`, `rooms-delete.ts` (the words of a deletion) and `managedBotRoomsApi.ts` in `src/dashboard/frontend/src/components/bots/` |

The clickable mockup is [managed-bots-rooms-mockup.html](../design/managed-bots-rooms-mockup.html).

## Test evidence

Run from the repository root, except where noted. All of them use temporary homes and made-up people. Two computers are two databases in one test, and the link between them is a fake.

| Item | Test | Proves |
| --- | --- | --- |
| membership | `src/dashboard/server/services/managed-bots/__tests__/rooms-membership.test.ts` | Two people read one piece of shared work and no private chat; a code counts once, for its person, until it ends; a revoke ends the stream and refuses messages, steps and downloads; a pause, an unlink and a computer that was away during the revoke. |
| handoff | `src/dashboard/server/services/managed-bots/__tests__/rooms-handoff.test.ts` | A lost link delivers once and the answer comes back; three tries with one id; a third bot answers, with what is left of the money, and the first asker stays; no answer when nothing was left to read that of the other bot; circles, other versions, files and the smaller limits; a credential does not cross; a lost grant stops the work and keeps the answer back; a stop is open until it is confirmed, also when it comes first. |
| handoff | `src/dashboard/server/services/managed-bots/__tests__/upkeep-limits.test.ts` | The ceiling of a request holds beside the budget of the bot, and over two turns; nothing starts once it is used up. |
| handoff | `tests/unit/lib/mcp/visibility.test.ts`, `tool-annotations.test.ts` | Who sees the two tools. |
| room | `src/dashboard/server/services/managed-bots/__tests__/rooms-posts.test.ts` | An unclear name keeps nothing; only named bots work; somebody who was taken out gets no later post, also after coming back; a later post is the newest when it goes out, also for who came in meanwhile, and its bot reads the thread until then; a request kept before the server went down is found again; the grant of each person; remote work stays open until the stop is confirmed; waiting and running work stop separately; threads, direct posts and codes for each reader; a person of a linked computer; files, a repeated operation, a closed room. |
| delete | `src/dashboard/server/services/managed-bots/__tests__/rooms-delete.test.ts` | A marker word is in each place of the table under Deleting, and after the deletion in no text column and no file but the transcripts, which are unchanged; a hook that writes or reports late; each credential; nothing is sent for an agent; an agent that cannot be stopped; a request made during the deletion; a late answer; threads, quotes and planned posts; no project memory. The same on a linked computer, also after its access ended; one that is off, older or unlinked; a request that arrives after its deletion; a computer that did not send the request; a third bot. A closed room with a file, a loose file, direct and planned posts and a stop that nobody confirmed, while another room stays as it was; who may delete it; the ask goes on after it is gone. |
| delete | `src/dashboard/server/services/managed-bots/__tests__/chats-away.test.ts` | An agent on another computer: the stop goes first, then its copy is deleted. |
| delete | `tests/unit/lib/overdeck/discovered-sessions.test.ts`, `sessions-feed.test.ts`, `src/dashboard/server/services/conversation/__tests__/transcript-index.test.ts` | The hidden session is in no list, search or count, its cost stays, and nothing writes its words again. |
| room | `src/dashboard/frontend/src/components/bots/__tests__/rooms-room.test.tsx` (from `src/dashboard/frontend`) | The page asks which bot is meant before it sends; a stop that is not confirmed stays in view; answers in their thread; viewers, a room that is away, members, invitations and connections; the question before a post or a room is deleted, and what the page says after it. |
| room | `src/dashboard/frontend/tests/pan-8198-bot-rooms.spec.ts` (Playwright, after `npm run build`) | The same in a browser against an isolated dashboard at 1280 and 390 px, from the keyboard, and offline. |
| all | `src/dashboard/server/__tests__/team-member-fence.test.ts`, `link-fence.test.ts`, `isolated-agent-fence.test.ts` | Which routes a teammate, an agent of a linked computer and an isolated agent reach at all. |
