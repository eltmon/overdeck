# Managed bot items

What a managed bot promised to do and has not done yet (PAN-8190): a commitment, what it waits for, the questions about it, and who has
it. The profile of a bot is in [Managed bot identity](identity.md), its chats are in [Managed bot chats](chats.md), and who may ask and
who may approve is in [Managed bot authority](authority.md). User page:
[What a bot promised to do](../../features/conversations.mdx#what-a-bot-promised-to-do).

**An item is a record, not a permission.** It holds a title, links and who has it. No route reads an item to decide what somebody may do.

**A requester is not an approver.** The person an item is for is a requester, also when they file, comment, write to the bot or hand the item over.
Only the operator in person answers a question (`isPersonCredential`), approves a step (`authority-effects.ts`) or closes an item
that still depends on something. The session of a bot, a linked computer and `pan` in a shell cannot.

## What exists and what does not

- An item lives on the computer that keeps the bot's profile. The session of a bot that works on another computer finds no items there, and
  `add_bot_item` answers `unknown-bot`. What a person writes about an item here goes into the chat of such a bot; no test covers that way.
- The page is for whoever can open the Bots page. A teammate gets the same data through the routes only.
- People do not file items on the page. A bot does it with `add_bot_item`; the route takes one from a person too.
- Pull requests are known only from what this computer already read from GitHub. An item asks GitHub nothing itself. While an item
  waits for a pull request on GitHub, Overdeck reads the checks of that one as well, also when the branch is not its own. On another forge
  the state stays unknown, which counts as not over.
- `other` as the reason for a wait means that Overdeck cannot see the event. Only its time wakes the item.
- A question names an agent that asked it. A person who wants to know something writes to the bot instead.
- No live person of a team and no live linked computer took part in a test. In a [live trial](../../.pan/uat/pan-8445/forge.md) (2027-01-01), a running bot made an item for a pull request on GitHub when it was asked to,
  and was told once that the checks failed. That it makes items at the right moment by itself is unverified.

## State ownership

The tables are in `overdeck.db`. Each has one file that writes it, except where the table says so.

| State | Owner | Notes |
| --- | --- | --- |
| `managed_bot_items` | `managed-bot-item-records.ts`; a rename of a project key also updates it (`project-key-rename.ts`) | Title, state, version, person, assignee, links, the wait, and the id of the question or step it hangs on. A unique index makes one event one item for a person at a bot. |
| `managed_bot_item_links`, `managed_bot_item_destinations` | the same | Workers and evidence; who may read the summary. |
| `managed_bot_item_notices` | the same | What a bot still has to be told. Written with the change, settled with the chat message. |
| `managed_bot_item_history` | the same | Every change with its operation id. Triggers refuse to alter or delete a line. |
| A question and its answer | `agent_questions` (`agent-question-records.ts`) | The item holds the id only. |
| A step that needs consent | `managed_bot_effects` ([authority](authority.md)) | The same. |
| The state of an issue, a pull request, a worker | the issue, GitHub, the agent | Read for each answer. Never copied into the item. |
| Whether a bot adds items | `managed_bot_items_off` (`managed-bot-records.ts`) | Changed with `POST /api/managed-bots/:id/state`, `items-off` and `items-on`. |

Rules the store and the driver keep:

- **Stored before answered.** An operation id counts once per host and bot; with other content it fails with `operation-reused`. A repeated request gets the
  first result before anything is checked again. Ids with a colon are Overdeck's own, and no caller can use one. A change
  names the version it was made for, else 409 `stale-version` with the newest one.
- **A change and its news are one transaction.** `items-resume.ts` puts the news into a chat in a second transaction, with the id of the
  notice as operation id. So a crash between them leads to one message, not to none or two.
- **News reaches one person's bot.** The chat is the one the item came from, while its person is alone in it; else a side chat with the key
  `item:<id>`, and another one, `item:<id>:2`, when somebody was let into that too. A notice for a bot that no longer has the item is dropped.
- **Every wait ends.** It has a reason, a source and a time: three days unless one is named, 90 at most. Only news since
  the last look wakes it, so checks that run again and fail again do. The driver looks every 10 seconds, and first after a start.
- **Checks count for one commit.** When the pull request has another head than the item, its checks and its merge do not count, and the item says
  that it is superseded.
- **One answer.** `answerManagedBotItemQuestion` claims the question, moves the item and writes the news together. It takes the answer when a bot asked, or when
  the asker has ended. An asker that still runs is told directly, and the item follows at the next look.

## Authorization

| Who | May |
| --- | --- |
| The operator in person | Everything: answer, override, take a linked issue or pull request away, switch items off. |
| `pan` in the operator's shell | Read and change items. Not answer, override or take away a link. |
| The person an item is for, with `view` at the bot and its project now | Read it. |
| The same person, with `request` as well | Comment, write to the bot, hand over, cancel, and mark done when nothing is open. The bot is told only while they have this right. |
| The session of a bot | The items its own job filed, and those of a chat in which their person is alone. It cannot cancel, share, override, or give an item to another bot; it can hand one to the operator. |
| A reporting destination, with `view` at the bot now | The state and one written summary. |
| Everybody else | The answer for an item that does not exist. |

Every call asks again. A handover checks that the person of the item may ask the target for work on its project now. The target starts at once, unless the item still waits or needs a decision, and
works with the rights of that person; the item adds none. A notice is held with `no-access` while the person has lost theirs.

## When something goes wrong

| What you see | What happened | What to do |
| --- | --- | --- |
| `live-dependency` with `dependencies` | An issue, a pull request, a worker, a question or a step is not over, or not known. | Finish it, or let the operator close the item with a reason. |
| `undelivered` on an item | The code says why: `no-access`, `bot-unavailable`, `chat-closed`, `too-many-waiting`. | Remove the cause. The driver tries again at each look. |
| `items-off` | The operator switched new items off for this bot. | Switch them on, or do without. |
| `too-many-items` | One person has 200 open items at the bot. | Finish or cancel some. |
| An item stays in **Waiting** though its source changed | A second dashboard on the home (`isPeerDashboard`) runs no driver. | Start the primary one. |

To stop it all, archive or pause the bot: its items stay, and what it should know waits.

## Code

| Part | File |
| --- | --- |
| Shapes and limits | `packages/contracts/src/managed-bot-items.ts` |
| Store | `src/lib/overdeck/managed-bot-item-records.ts` |
| `commitments`: who reads and writes, links, dependencies | `src/dashboard/server/services/managed-bots/items-commitments.ts` |
| `resume`: waits, questions, handover, end, and the driver | `src/dashboard/server/services/managed-bots/items-resume.ts`, started in `src/dashboard/server/main.ts` |
| The one door for answers | `src/dashboard/server/services/agent-questions.ts` |
| Rows in Needs you | `managedBotNeedsYouRows` in `src/dashboard/server/services/needs-you-feed.ts` |
| MCP tools of a bot's session | `list_bot_items`, `add_bot_item`, `update_bot_item` in `src/lib/mcp/tools-bot-tasks.ts` |
| Routes | `src/dashboard/server/routes/managed-bots.ts`; the fence for a bot's session is in `src/dashboard/server/isolated-agent-fence.ts` |
| `board`: page and phone | `src/dashboard/frontend/src/components/bots/items-board.tsx`, `managedBotItemsApi.ts`, `../mobile/MobileNeedsYou.tsx`; the approval in a chat is in `chats-thread.tsx` |

The clickable mockup is [managed-bots-items-mockup.html](../design/managed-bots-items-mockup.html).

## Test evidence

Run from the repository root, except where noted. All of them use temporary homes and made-up people, and fakes for GitHub, the tracker and agents.

| Item | Test | Proves |
| --- | --- | --- |
| commitments | `src/dashboard/server/services/managed-bots/__tests__/items-commitments.test.ts` | One event gives one item with its links, also after a restart; a destination reads its summary only, and loses it with its access; stale and repeated changes; what a session may link. |
| resume | `src/dashboard/server/services/managed-bots/__tests__/items-resume.test.ts` | A question outlives its asker and is answered once, by the operator only; a handover keeps the links, wakes one bot and gives it no approval; a superseded check closes nothing; the wait of three days; news that could not be told; nothing in a chat others read; switching items off keeps steps and chats. |
| resume | `tests/unit/lib/mcp/tools-bot-tasks.test.ts`, `visibility.test.ts` | The tools of a session and the routes they use. |
| resume | `src/dashboard/server/__tests__/isolated-agent-fence.test.ts`, `link-fence.test.ts`, `team-member-fence.test.ts` | Who reaches the routes at all. |
| board | `src/dashboard/frontend/src/components/bots/__tests__/items-board.test.tsx` (from `src/dashboard/frontend`) | The exact dependency; one answer clears the desktop count and the phone; an approval offers no answer; a cancellation leaves the pull request; the approval and the receipt in the chat of a bot without items; a lost change repeated once; empty, error and old states. |
| board | `src/dashboard/frontend/tests/pan-8190-managed-bot-items.spec.ts` (Playwright, after `npm run build`) | The same in a browser against an isolated dashboard at 1280 and 390 px, from the keyboard, with a second page as the phone, and offline. |
