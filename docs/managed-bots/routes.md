# Managed bot routes

How a thread in Slack, Google Chat, GitHub or Linear reaches one named bot, and how its answer comes back (PAN-8194). Telegram and Discord use the same routes; how their
messages come in and go out is in [Telegram and Discord for managed bots](messengers.md) (PAN-8195). The profile of a bot is in
[Managed bot identity](identity.md), its chats are in [Managed bot chats](chats.md), and who may ask and who may approve is in
[Managed bot authority](authority.md). User pages: [Slack](../../configuration/slack.mdx#ask-a-named-bot),
[Google Chat](../../configuration/google-chat.mdx#ask-a-named-bot), [Linear](../../configuration/linear-agent.mdx#ask-a-named-bot) and
[GitHub](../../configuration/issue-trackers.mdx#ask-a-named-bot).

**A route puts one bot behind one connected account.** A message that names the bot becomes a message in a side chat of the person who wrote it, one for each thread.
The chat driver (`chats-resume.ts`) takes it from there, so there is no second way to start an agent. The answer goes to the same thread and nowhere else.

**A requester is not an approver.** The people of a route can ask, read and get an answer. Only the operator, with their own sign-in to the dashboard and the `approve`
right, allows a sensitive step. Nothing that is written in a thread settles one, and no grant is derived from a text, a mention, an assignment, a label, the
owner of a task, a schedule, a relay or a parent agent.

## What exists and what does not

- One Slack app serves every bot, so each answer stands there as Overdeck, with the name of the bot in its first line. A bot with a Slack app of its own can be reached by a mention of that app. The answers still
  come from Overdeck.
- Overdeck gets a Slack message only when it is mentioned, in a direct message, or in a thread it works in. A mention of a bot's own app alone reaches it only there.
- A repository and a Linear team have no default bot. Without the name of a bot a request is a delegation, as before, and so is every later comment there without one. One question to a bot does not bind the issue. Only a reply in the Linear session of a bot goes on with that bot.
- A route is made on the computer that keeps the bot's profile. There is no remote write.
- Slack takes files as its rooms do (`chat-answer-files.ts`). Google Chat gets a text file of up to about 25 KB as text, and no other file: a [download link](../CONNECT-SERVICE.md) is only for the answers that the operator sends in To approve, because the decision about a step does not tell of one. GitHub and Linear get a text file as a block of code, and no other file.
- There is no button that sends an answer again. Its text is in the chat of the bot.
- The `view`, `request` and `reply` rights of a route are for that account only. The same person in another workspace is somebody else.
- **Unverified live:** Slack, Google Chat, GitHub and Linear were fakes and made-up events in the tests. No message was sent to a real workspace, repository or team, and no running agent
  took part.

## State ownership

The tables are in `overdeck.db`. `managed-bot-route-records.ts` writes the first five, and `managed-bot-route-deliveries.ts` the last.

| State | Notes |
| --- | --- |
| `managed_bot_routes` | One bot behind one connection, with its version and the grants that came with it. Unique indexes allow one active route for a bot and for an own app in an account. |
| `managed_bot_route_places` | Its channels, spaces, repositories or teams. One default bot for a place. |
| `managed_bot_route_history` | Every change with its operation id. Triggers refuse an update and a delete. |
| `managed_bot_route_threads` | Which chat belongs to which person in which thread. The key is the provider, the installation, the place, the thread, the audience, the host, the bot and the person. |
| `managed_bot_route_turns` | One message for one bot: `accepted`, `ready`, `asked`, `over`. The id of its event counts once for a host and bot. The text is here only until the chat has it. |
| `managed_bot_route_deliveries` | Each post with its state, its tries and a fixed code. A message and an artifact (`answer`, `late`, `file:<effect>` and so on) have one row. |
| The message, the answer and the files | The [chats](chats.md). |
| Who may ask | `managed_bot_grants` ([authority](authority.md)), with the principal `chat` and the id `<provider>/<installation>/<person>`. |
| The head and the checks of a pull request | The GitHub state of this computer. Read when it is shown, never copied. |

Rules the stores and the drivers keep:

- **Stored before answered.** A turn is in the database before the event counts as done. An operation id counts once per host and bot; with other content it fails with `operation-reused`. A change names the version it was made
  for, else 409 `stale-version`.
- **GitHub hears it last.** The webhook answers 200 when the request is stored, and 503 when it could not be, so that the delivery can be sent again.
- **The yes is for one bot in one project.** When the route has another bot or project by then, the message starts nothing.
- **Nobody guesses.** Two names, or a name that no bot here has, start nothing. Only the first words count, and not those of a quotation or of code. A bot that is not behind this place gets the same words as one that does not exist.
- **One job for one issue.** A mention and an assignment of the same issue are one chat. An assignment adds nothing while the bot works on it, and an issue with an agent keeps its agent.
- **One commit.** A request on a pull request holds the commit that was reviewed, else the newest one when it came. It is read before the request waits for the operator, and not again. When it is not known, nothing is said about a commit. A check of another commit changes nothing, and review notes go to the commit that was asked about.
- **No blind second post.** `sending` is stored before anything is sent. What surely did not arrive is tried again after 30 seconds, then after twice as long up to 30 minutes, 8 times at most and within a day. What may have arrived is looked up
  first: Slack by the mark in the post, GitHub by a hidden mark, Linear by the id of the activity. Google Chat makes no second post with the same id. When nobody can look, it stays `unknown`.
- **A day.** A thread that is not reached, or a bot without an answer, ends after a day. An answer that comes later stays in the chat.
- **Ended is ended.** A disconnect ends the route, its threads, its grants and what waits, and it stops the work. A route that is made again has a new id, so nothing earlier belongs to it. A switch does the same and opens no chat of the earlier bot to the other one. The id of an own Slack app does not go along.
- **A place that is taken away ends.** An edit without a channel, space, repository or team ends the threads there in the same transaction, unless the bot works everywhere in the account. Nothing more is taken or posted there, and the work stops. When the place comes back, new chats begin.
- **A stop wins.** What is stopped while the chat takes the message is stopped in the chat as well.
- **A file stays until it is over.** The copy that the operator allowed is kept until its post is over, also for more than a day. A step that was not filed leaves no copy.
- **A file that is too large goes nowhere.** Telegram and Discord say so (`too-large`). The thread gets a line with the name of the file, the delivery is `failed`, and the file stays in the chat.
- **Access from elsewhere stays.** An edit changes only the grants of its route. Somebody who is not named any more loses their access to the bot.

## Authorization

| Who | May |
| --- | --- |
| The operator in person | Connect, preview, edit, switch, disconnect, and see what became of the answers. Allow or deny each step. |
| A person of the route | Ask the bot where the route takes messages, go on in the thread, stop their own request. |
| Somebody who may use Overdeck there but is not in the route | Nothing of the bot. What they wrote can stand in the thread that the bot reads, as a quotation with its author. |
| The bot | Answer in the thread. Ask for a file (`thread.file`) and for the steps in [authority](authority.md). |
| `pan`, an agent, a linked computer, a connected app | Nothing of the routes. |

These checks stay apart, and each message passes all of them:

1. The provider's event names the person. A name in the text counts for nothing. GitHub events need a valid signature.
2. The person may use Overdeck there: the list of the connection, or write access to the repository on GitHub now and the same installation.
3. The person has a grant at the bot now. It is asked again before the agent gets the message and before each post.
4. A message of anybody but the owner waits in "To approve" (`approval-gate.ts`), and no model reads it before that.

Earlier messages, quotations, files and text of a tracker reach the bot between marker lines as data. A decision about a step waits on the Bots page. A direct chat gets a fixed line without a detail, and another one when the step is over. A place that others read gets neither (`planQuestions` in `routes-reply.ts`, PAN-8481). The bytes of a file are copied when the bot asks, so the operator allows
exactly those. Secrets of a known form are taken out of the text of every post; one of an unknown form is not found.
A file goes out as it is. One in which a secret of a known form is found is refused, and nothing else is looked for, so the operator looks at the file before they allow it. Logs hold ids and codes only.

## When something goes wrong

| What you see | What happened | What to do |
| --- | --- | --- |
| "more than one bot can be meant" | The message names two bots, or the thread has two and the mention names none. | Begin with one name. |
| "no bot with this name can be reached here" | No such bot, or its route does not cover the place. | Look under **Connected accounts**. |
| "you cannot ask this bot from here" | No live grant. | The operator edits the route. |
| `place-tied` when connecting | The place hands its messages to a conversation. | Disconnect it there, or choose another place. |
| `connections-unread` | overdeck.ai or GitHub did not answer, so nobody can tell whether the account is connected. | Try again. |
| `grant-too-small` when connecting | The person has access to this bot from elsewhere, without this project or without an answer. There is never a second grant. | Take that access away on the Bots page, then connect again. |
| "works in another project than the one on the card" | The route got another project while the message waited in "To approve". | Decline the message. Its writer sends it again. |
| A delivery `waiting` with `not-reached` or `not-connected` | The service is not reached. | Nothing at first. Overdeck tries 8 times at most and for a day at most, so a long fault or a rate limit can end it earlier, as `gave-up`. Then take the answer from the chat of the bot. |
| A delivery `unknown` | A post may have arrived, and nobody could look. | Look at the thread. The text is in the chat. |
| A delivery `blocked` | The access, the route, the bot or the commit is not what it was. | Its reason says which. Ask again after you changed it. |
| Nothing is posted at all | A second dashboard on the home (`isPeerDashboard`) posts nothing. | Start the primary one. |

To stop it all, disconnect the route, or pause or archive the bot.

## Code

| Part | File |
| --- | --- |
| Shapes, limits and the reading of a name | `packages/contracts/src/managed-bot-routes.ts` |
| Stores | `src/lib/overdeck/managed-bot-route-records.ts`, `src/lib/overdeck/managed-bot-route-deliveries.ts` |
| `thread`: which bot, which person, which chat | `src/dashboard/server/services/managed-bots/routes-thread.ts`; the port is `routes-port.ts`; it is asked in `chat-delegation.ts` |
| `tracker`: GitHub and Linear | `src/dashboard/server/services/managed-bots/routes-tracker.ts`, asked in `src/dashboard/server/routes/webhooks.ts` and `factory-linearStart.ts` |
| `reply`: what goes out and when | `src/dashboard/server/services/managed-bots/routes-reply.ts`, started in `src/dashboard/server/main.ts` |
| `reply`: the four services | `src/dashboard/server/services/managed-bots/routes-rooms.ts` |
| Connect, preview, edit, switch, disconnect | `src/dashboard/server/services/managed-bots/routes-setup.ts`, `routes-setup-deps.ts` |
| `connections`: the page | `src/dashboard/frontend/src/components/bots/routes-connections.tsx`, `routes-form.tsx`, `managedBotRoutesApi.ts` |
| What did not reach the thread, in the chat of the bot | `src/dashboard/frontend/src/components/bots/chats-thread.tsx`, from `GET /api/managed-bots/chats/:id/deliveries` |
| MCP tool `send_bot_file` | `src/lib/mcp/tools-bot-tasks.ts` |
| Routes | `src/dashboard/server/routes/managed-bots.ts` |

The clickable mockup is [managed-bots-routes-mockup.html](../design/managed-bots-routes-mockup.html).

## Test evidence

Run from the repository root, except where noted. All of them use temporary homes, made-up people, and fakes for the four services and the agents.

| Item | Test | Proves |
| --- | --- | --- |
| thread | `src/dashboard/server/services/managed-bots/__tests__/routes-thread.test.ts` | Two bots in one Slack thread get only the turns that name them; the default of a Google Chat space goes to the computer of its bot; a second person has a chat of their own; one event counts once, also over a restart; somebody without access starts nothing and is quoted with their name; connecting is for the operator in person; a switch tells the other bot nothing; a yes does not count for another project; a stop during the handover; access from elsewhere; accounts that could not be read. |
| tracker | `src/dashboard/server/services/managed-bots/__tests__/routes-tracker.test.ts` | One chat for a repeated assignment and a mention; a check of another commit changes nothing; an unknown bot and a repository that is not approved get the same words; nobody without write access and no other installation; no command from a quotation or code; the labels, mentions and replies of Linear; the reviewed commit, and the one of the time when a request waited. |
| reply | `src/dashboard/server/services/managed-bots/__tests__/routes-reply.test.ts` | One file and one answer when the host stops right after the file went out; the end after a day; no blind second post; nothing in a thread settles a permission; the bytes that were allowed; nothing after the access or the route ended; nothing old after a disconnect and a new connection; a file that is too large is told in the thread and in the chat, and goes nowhere else; review notes on the right commit; the access is asked again after the look for an unsure post; one copy of a file, kept until its post is over. |
| tracker | `tests/unit/dashboard/routes/webhooks.test.ts` | GitHub gets 200 only when the request is stored. |
| connections | `src/dashboard/frontend/src/components/bots/__tests__/routes-connections.test.tsx` (from `src/dashboard/frontend`) | The handle, the people, the worker, the poster and the approver of an account; a preview that saves and sends nothing; disconnect, switch and a change that somebody else made; empty, error and old states. |
| connections | `src/dashboard/frontend/tests/pan-8194-bot-accounts.spec.ts` (Playwright, after `npm run build`) | The page in a browser against an isolated dashboard at 1280 and 390 px, from the keyboard, and offline. The Slack account, its channels and the answer of the preview are made up. |
