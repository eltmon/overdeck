# Managed bot surfaces

Where the operator finds the bots and their work: the list beside every page of Bots, the page of one bot, and the bots on a phone (PAN-8200). Each
part that a page shows has its own document: [identity](identity.md), [chats](chats.md), [items](items.md), [work](work.md), [rooms](rooms.md),
[automation](automation.md), [memory](memory.md), [accounts and apps](apps.md), [upkeep](upkeep.md) and [authority](authority.md). User pages:
[Organize your bots and find their work](../../configuration/bots.mdx#organize-your-bots-and-find-their-work) and
[Your bots on the phone](../../configuration/phone.mdx#your-bots-on-the-phone).

**A requester is not an approver.** A requester supplies the input of a task. An approver is the operator in person: a separately authenticated credential
with the right to approve, checked by the server at the decision. Nothing on these pages makes one out of the other: no chat text, no owner of a task, a
chat or an item, no author of a rule, no relay, no parent of a worker, no folder and no habit.

**These pages decide nothing.** They show what the server gives this person, and they send a decision to the one route that settles it. A list leads to the
exact step or question. It has no button that approves.

## What exists and what does not

- The layout (folders, order, pins, icons) is for the operator. It names ids and gives no access. A bot that the server does not list is not shown, and what
  was read about it leaves the browser (`forgetAll`).
- A *job* is no record. `jobsOf` in `surfaces-work.tsx` puts the sent work and the item of the bot together when they have the same issue, or the same chat
  when the work has no issue.
- A bot of a linked computer has its habits over there. Here they are not shown.
- The phone has the pages of `/bots` at `/m/bots`, not copies of them. Creating a bot and changing its profile, state, accounts and budget needs the operator
  at the dashboard (`mayManage` in `identity-directory.ts`). The token of a paired phone never counts as that, and PAN-8200 did not widen it.
- A page that only the dashboard has (Settings, Agents, new project) does not open on the phone. A notice names it.
- Files that were added to a draft are not kept when the phone app restarts. The text is.
- **Unverified:** no real iPhone or Android phone, no push service of Apple or Google and no real screen reader took part. The tests use a browser with a
  phone screen and touch, the shell of the app with stand-ins for its native parts, and accessible names and roles.

## State ownership

| State | Owner | Notes |
| --- | --- | --- |
| `managed_bot_layouts` | `src/lib/overdeck/managed-bot-layout-records.ts` | One row for each person: the layout, its revision, and the operation that saved it. |
| `managed_bot_habits` | `src/lib/overdeck/managed-bot-habit-records.ts` | One row for the computer and one for each bot with choices of its own. A habit fills in what a request leaves out. |
| Steps, grants, receipts | [authority.md](authority.md) | These pages keep no copy that outlives the page. |
| Chats, items, work, rooms, rules | their own documents | The same. |
| The open page | the address | `/bots?…`, and the same query at `/m/bots?…`. `botsPath`, `phoneBotsPath` and `goToBots` in `managedBotChatsApi.ts` are the only writers. |
| What a visit of a page had open, and its scroll position | memory of the page, by visit (`surfaces-back.ts`) | Gone after a reload. |
| Drafts | `surfaces-drafts.ts` | In memory. On a phone also in `localStorage`, one key for each computer: `overdeck.bots.drafts:<computer>`. Nothing sends one by itself. |
| What was pushed | `~/.overdeck/logs/push-sent.jsonl` | Keys `bot:<id of the step, question or item>`, with fixed titles. |

Rules:

- **Stored before answered, and once.** A change of the layout or the habits names the revision it was made from and an operation id. An older revision gets
  409 `stale-revision`. The layout is made again on the newer one (`surfaces-layout.ts`). A repeated operation gives the same answer and changes nothing.
- **One decision.** `POST /api/managed-bots/effects/:id/decide` repeats the digest of the step that was on the screen. The first decision settles it. Each
  later one gets 409 `closed` with the outcome, which the page shows (`whyNot` in `authority-review.tsx`).
- **No decision waits.** `decideEffect` sends nothing when the browser is offline or the connection to Overdeck is down. It gives up when the network goes
  away. There is no queue and no retry. After a lost answer the page reads the steps and says whether this one still waits.
- **Read first, then decide.** When the phone comes back to the front, to the network or to Overdeck, `readDecisionsAgain` marks the steps as old.
  `useMayDecide` is false until they were read again, so a button does nothing before that.

## Authorization

| Caller | Layout | Habits | See steps, decide | Create or change a bot |
| --- | --- | --- | --- | --- |
| Operator at the dashboard (root session) | read, change | read, change | yes | yes |
| Paired phone of the operator (`read:state`, `tell`, `operate`, `approve`) | read, change | read | yes, with `approve` | no |
| Device or token without `approve` | as its scopes allow | read | no | no |
| Internal token, `pan` in a shell | read, change | read | no | yes |
| Teammate, chat sender, outside caller | no | no | no | no |
| Session of a bot, its workers, a linked computer | no | no | no | no |

A teammate who opens `/bots` or `/m/bots` reads "You have no access to this page. Ask the person who runs this Overdeck." The page names no bot and no
work. `src/dashboard/frontend/src/lib/teammateRefusal.ts` holds the sentence for both.

The route scopes are in `src/dashboard/server/route-scopes.ts`. The services check the person again at each call, through `identify` in
`authority-admission.ts`. The page only hides what would be refused.

## On the phone

- `/m/bots` is the tab `bots` of the phone shell (`mobileNavigation.ts`). Back leads up: a chat to its bot, a page of a bot to its Home, and everything else to
  the list. A chat has no tab bar.
- Links are caught before the pages handle them (`phoneTargetOf` in `surfaces-phone.tsx`): an issue opens its sheet, a file goes to the share sheet of the app,
  an address outside goes to the browser of the phone, and a page that only the computer has gets a notice.
- **Scope of a computer.** The address names no computer. A notification of the app carries the computer that sent it, and the shell switches to that one before
  it opens the path (`notificationLink.ts`). Each computer has its own query client and its own drafts. `keepBotDraftsOf` deletes the drafts of a computer that is
  not paired any more.
- **Notifications.** `pendingItemFromManagedBot` in `src/lib/push/classify.ts` has three fixed texts: a step, a question, an item that was handed over. They name no bot
  and hold no text, also with previews on, and they have no button. A step can be approved only next to all that the yes covers. The scan runs with the one
  for conversations, every 5 seconds while something can be notified (`scanManagedBots` in `needs-you-push-service.ts`).

## Recovery

| What you see | What happened | What to do |
| --- | --- | --- |
| `not-allowed` at the layout | The caller is not the operator. | Sign in as the operator. |
| `stale-revision` at the layout | Another screen was faster. | Nothing. The page makes the change again. |
| `stale-revision` at the habits | The same. | Look at it again and save. |
| `This bot is not here` | The id is gone, or it is not for this person. No other bot is shown in its place. | Choose a bot. |
| `… was decided before, here or on another device` | The step was settled. | Read the outcome. Nothing ran twice. |
| `No answer came, and … still waits` | The connection broke before the decision arrived. | Decide again. |
| A step is `unknown` | Overdeck stopped while it ran. | Look at the target. It is not repeated. |
| `This list may be old` | Overdeck does not answer. | Start it. Drafts stay. |
| A notification opens the Machines list | The app is not paired with that computer. | Pair it again. |

To take the arrangement back, delete the folders. To stop the notifications, turn off their type on the phone. To take the access of a phone away, revoke it
under Settings → Anywhere → Paired devices.

## Code

Frontend files without a folder are in `src/dashboard/frontend/src/components/bots/`.

| Part | File |
| --- | --- |
| Shapes and the check of a layout | `packages/contracts/src/managed-bot-surfaces.ts` |
| Layout: `layoutManagedBotSurfaces` | `src/dashboard/server/services/managed-bots/surfaces-layout.ts` |
| Habits: `habitsManagedBotSurfaces` | `src/dashboard/server/services/managed-bots/surfaces-habits.ts` |
| Routes | `src/dashboard/server/routes/managed-bots.ts` |
| The list: `NavigationManagedBotSurfaces` | `surfaces-navigation.tsx`, `surfaces-layout.ts`, `surfaces-icon.tsx` |
| What waits, the search, what is forgotten | `surfaces-find.ts` |
| The page of a bot: `DetailManagedBotSurfaces` | `surfaces-detail.tsx`, `surfaces-home.tsx`, `surfaces-work.tsx`, `surfaces-activity.tsx`, `surfaces-habits.tsx` |
| Visits and drafts | `surfaces-back.ts`, `surfaces-drafts.ts` |
| The phone: `PhoneManagedBotSurfaces` | `surfaces-phone.tsx`; its row on Home and Tools and its title in `../mobile/phoneBots.tsx` |
| Decisions | `authority-review.tsx`, `managedBotAuthorityApi.ts` |
| Needs you and push | `src/dashboard/server/services/needs-you-feed.ts`, `needs-you-push-service.ts`, `src/lib/push/classify.ts` |
| The phone app | `apps/mobile/src/shell/ShellApp.tsx` |

The clickable mockups are [managed-bots-surfaces-mockup.html](../design/managed-bots-surfaces-mockup.html) and
[managed-bots-phone-mockup.html](../design/managed-bots-phone-mockup.html).

## Test evidence

Frontend tests run from `src/dashboard/frontend`, the test of the app from `apps/mobile`, and all others from the repository root. They use temporary homes, made-up people
and stand-ins.

| Item | Test | Proves |
| --- | --- | --- |
| navigation | `src/dashboard/server/services/managed-bots/__tests__/surfaces-layout.test.ts` | The layout after a restart and on a paired phone; a repeated change counts once; an older one is refused; only the operator. |
| navigation | `src/components/bots/__tests__/surfaces-navigation.test.tsx` | Order, pins, icons and folders by mouse, keyboard and menu; each decision counted once; a job found in a folded folder; a deleted folder keeps its bots; a bot without access leaves the browser. |
| detail | `src/dashboard/server/services/managed-bots/__tests__/surfaces-habits.test.ts` | Defaults for the computer and one bot, who may change them, and that they allow nothing. |
| detail | `src/components/bots/__tests__/surfaces-detail.test.tsx` | The tabs; one job with its thread, worker, evidence and decision; Back with the draft and the place; the last known state of a bot that is paused or away. |
| phone | `src/components/bots/__tests__/surfaces-phone.test.tsx` | The phone and the desktop settle a step once; nothing is sent without a network or later; the steps are read again before a decision; the way through the pages and back; drafts for each computer; where links lead. |
| phone | `src/components/bots/__tests__/authority-review.test.tsx` | The outcome of a step that another device decided; a lost answer. |
| phone | `src/components/mobile/__tests__/PhoneHome.test.tsx`, `MobileNeedsYou.test.tsx` | The row on Home; a row of Needs you opens the exact step. |
| phone | `src/dashboard/server/services/managed-bots/__tests__/items-resume.test.ts` | One notification for each step, question and handed item, at its exact address and without a name or a text. |
| phone | `src/shell/__tests__/ShellApp.test.tsx` in `apps/mobile` | A notification opens on the computer that sent it; the drafts of a computer go with it. |
| all | `tests/pan-8200-bot-surfaces.spec.ts` (Playwright, after `npm run build`) | In a browser against an isolated dashboard at 1280 and 390 px: the list, the page of a bot, and the phone; names, focus and height of the controls; nothing cut at the side; one decision for a phone and a desktop; offline and back. |
