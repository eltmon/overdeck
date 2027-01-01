# Managed bot automation

The rules that give a managed bot work at a time or for an event (PAN-8192). The profile of a bot is in [Managed bot identity](identity.md), its
chats are in [Managed bot chats](chats.md), and who may ask and who may approve is in [Managed bot authority](authority.md). User pages:
[Rules for managed bots](../../configuration/triggers.mdx#rules-for-managed-bots) and
[Work at a time, or when something happens](../../features/conversations.mdx#work-at-a-time-or-when-something-happens).

**A run is one message.** When a run begins, Overdeck writes one message into the chat of its destination. The chat driver
(`chats-resume.ts`) takes it from there and never gives one message to an agent twice by itself. So there is no second way to start an
agent, and a restart after the agent took the work starts nothing again.

**A requester is not an approver.** The person a rule is for is a requester, also when they wrote it, run it now or cancel it. Only the operator, with
their own sign-in to the dashboard and the `approve` right, switches a rule on or approves a step. A chat text, a schedule, an event, a relay, `pan` in a shell, the
session of a bot and a worker it started cannot, and no grant is derived from any of them.

## What exists and what does not

- A rule lives on the computer that keeps the bot's profile. There is no remote write: a rule for a bot of a linked computer is made there.
- Mail, meetings and events of Composio (`mail`, `calendar`, `app`) come from the accounts that the operator connected for the bot
  ([Accounts and apps](apps.md)). Each names its bot and project in `place`, so it starts no rule of another one.
- The schedules of conversations (`conversation-schedule-service.ts`) are as they were. A rule is not one of them.
- The branch filter is about the head branch of a pull request, not its base.
- The text of an event is dropped when its run begins. A run that is done again is told what the event was about, and that its text is gone.
- During a run a bot can still suggest something for its memory. The operator decides on a suggestion, as always.
- **Unverified live:** Slack and Google Chat were only fakes and signed fixtures in the tests, and no message was sent to a real workspace. In a [live trial](../../.pan/uat/pan-8445/forge.md) (2027-01-01), a rule of a running bot ran at its time, made up for a missed
  time once, and ran once for a real event of GitHub, `pull-request.opened`. `check.failed` was not tried with a real event.

## State ownership

The tables are in `overdeck.db`, and `managed-bot-automation-records.ts` is the one file that writes them, except where the table says so.

| State | Notes |
| --- | --- |
| `managed_bot_rules` | The rule, its state (`draft`, `enabled`, `paused`, `done`, `removed`), its version, the version the operator confirmed with the readers of that moment, and the next time. |
| `managed_bot_rule_history` | Every change with its operation id and who made it. |
| `managed_bot_rule_runs` | A run with its state, and apart from it the state of its answer for a connected chat. `occurrence` is unique in a rule: `at:<time>`, `manual:<operation>`, `event:<hash>`, `rerun:<operation>`. |
| `managed_bot_rule_receipts` | A line for each state a run or its delivery went through, with a fixed code and no text of anybody. |
| The message and the answer | `managed_bot_chat_messages` ([chats](chats.md)). The run holds the id only. |
| What a run may do | The rule, read at each step by `managedBotAutomationLimit`. |
| The state of an issue, a pull request, an open item | Its own source. Read for the look before a run, never copied. |
| A thread of a connected chat, and whether its person may use it | The thread relays of Slack and Google Chat, through `chat-rooms.ts`. The rule holds the key and the words the chat gave for it. |

Rules the store and the drivers keep:

- **Stored before answered.** An operation id counts once per host and bot; with other content it fails with `operation-reused`. A change names the version it was made
  for, else 409 `stale-version`. Cancelling works for every version, because somebody who stops a run must not lose against an edit.
- **A yes is for what was read.** The confirmation repeats the digest of the rule, its version, its person and who reads the answers. Somebody who cannot confirm gets no digest.
- **One run for one time or one event.** A rule moves on to its next time and stores what was due in one step. An event is stored before its sender gets an answer. A GitHub event is
  keyed by what happened, a webhook by its signed body or its content.
- **Missed times.** Of the times that passed while nobody looked, the last is made up for when it is less than a day old. The others are one skipped line with their number.
- **One commit.** A run for a pull request does not begin when the pull request has another head by then (`head-moved`). When the head moves later, the result says so (`older-head`).
- **Two outcomes.** A run ends as its message does. What became of the answer is another field: `pending`, `sending`, `delivered`, `unknown`, `blocked`, `failed`, `canceled`.
- **No second post.** `sending` is stored before anything is sent. What surely did not arrive is tried again after 30 seconds, then after twice as long up to 30 minutes, 8 times at most and within a day. What
  may have arrived is `unknown`. Slack has no id for a post, so the thread is searched for the mark of the run first; Google Chat makes no second post with the same id. When nobody can look, nothing is sent again.
- **No other place.** An answer whose destination is refused is `blocked` and stays in the chat of the run.

## Authorization

| Who | May |
| --- | --- |
| The operator in person | Everything, and alone: switch a rule on. |
| `pan` in the operator's shell | Read, write, pause, run, cancel, run again and remove rules. Not switch one on. |
| The person a rule is for, with `view` at the bot and its project now | Read it. |
| The same person, with `request` as well | The same changes as the shell, and choose a connected thread of their own while they may use it. |
| The session of a bot, when its person is alone in the chat | Read and propose rules for that person, edit a draft, and pause. Not choose a connected thread, and nothing at all during a run of a rule. |
| Another isolated agent, also a worker of a bot | Nothing: `isolated-agent-fence.ts` refuses every route of the rules. |
| Everybody else | The answer for a rule that does not exist. |

Access is checked again when a rule is saved, when it is switched on, before each run, at each step of the bot, and before each try to deliver. A run works with the rights its person has then. It can read and
answer, and beside that do only what the rule names (`items`, `tool.call`, `issue.start`, `workers.start`). A step that needs consent still needs it each time, and one that waits ends with its rule.

Who sent an event is verified before a rule hears of it: the signature and the replay check in `routes/webhooks.ts`, the secret address, signature, size and replay check in `lib/triggers`, and the approval
gate of a chat in `chat-delegation.ts`. The text is redacted, cut at 8,000 characters and given to the bot as quoted data. Logs and receipts hold codes and ids only.

## When something goes wrong

| What you see | What happened | What to do |
| --- | --- | --- |
| `other-digest` at the confirmation | The rule or its readers changed since the page showed them. | Read it again. |
| `not-enabled` at run or rerun | The rule is a draft, paused or done. | Confirm it. |
| A run that is `skipped` | Its code and its reason say why: `rule-changed`, `no-access`, `head-moved`, `room-off` and so on. No agent was called. | Remove the cause, then rerun it. |
| `run-over` at a cancellation | The run has ended, and its answer is sent or on its way. | Nothing. |
| `stop-failed` at a cancellation | The terminal backend did not stop the agent. The run stays as it was. | Try again. |
| A delivery that stays `pending` with `room-not-reached` | The provider of the chat does not run here or is not connected. It counts as no try. | Connect the chat. After a day it is over. |
| Rules that do nothing | A second dashboard on the home (`isPeerDashboard`) runs no driver. | Start the primary one. |

To stop it all, pause or archive the bot: nothing of its rules begins. For a paused bot a due run is held for a day at most.

## Code

| Part | File |
| --- | --- |
| Shapes, limits and words | `packages/contracts/src/managed-bot-automation.ts` |
| Store | `src/lib/overdeck/managed-bot-automation-records.ts` |
| `rules`: who reads, writes and confirms | `src/dashboard/server/services/managed-bots/automation-rules.ts` |
| `rules`: times and runs, the driver | `src/dashboard/server/services/managed-bots/automation-runs.ts`, started in `src/dashboard/server/main.ts` |
| `events`: filters and runs | `src/dashboard/server/services/managed-bots/automation-events.ts`; GitHub is read in `automation-github-events.ts`; the port is `automation-event-port.ts` |
| `events`: where they come in | `src/dashboard/server/routes/webhooks.ts`, `src/lib/triggers`, `src/dashboard/server/services/chat-rule-events.ts` |
| `history`: the answer for a connected chat | `src/dashboard/server/services/managed-bots/automation-delivery.ts`, and the threads in `src/dashboard/server/services/chat-rooms.ts` |
| `history`: the page | `src/dashboard/frontend/src/components/bots/automation-history.tsx`, `automation-form.tsx`, `managedBotRulesApi.ts` |
| MCP tools | `src/lib/mcp/tools-bot-rules.ts` |
| `pan bot rule` | `src/cli/commands/bot-rules.ts` |
| Routes | `src/dashboard/server/routes/managed-bots.ts` |

The clickable mockup is [managed-bots-rules-mockup.html](../design/managed-bots-rules-mockup.html).

## Test evidence

Run from the repository root, except where noted. All of them use temporary homes and made-up people, and fakes for GitHub, Slack, Google Chat and agents.

| Item | Test | Proves |
| --- | --- | --- |
| rules | `src/dashboard/server/services/managed-bots/__tests__/automation-rules.test.ts` | The next three local times across the change of the clocks; an invalid recurrence or destination saves nothing; only the operator in person confirms, and every edit needs it again; a one-time rule runs once, also after a restart and with two servers; no agent when the look before a run does not hold; a run does only what its rule allows. |
| events | `src/dashboard/server/services/managed-bots/__tests__/automation-events.test.ts` | One signed event makes one run; a wrong signature, person, project, branch, event or a fork starts nothing; stored before it is answered; a run is bound to its commit; 20 an hour; credentials are taken out. |
| events | `tests/unit/lib/triggers/` and `src/dashboard/server/routes/__tests__/` | Addresses, signatures and replays of webhooks. |
| history | `src/dashboard/server/services/managed-bots/__tests__/automation-delivery.test.ts` | An answer arrives once after a restart, without another run; one catch-up after a day offline; a refused place blocks the answer and nothing goes elsewhere; pauses and the end of the tries; a canceled run apart from its delivery. |
| history | `src/dashboard/frontend/src/components/bots/__tests__/automation-history.test.tsx` (from `src/dashboard/frontend`) | The same on the page; a lost change repeated once; a draft switched on with the digest that was shown; empty, error and old states. |
| history | `src/dashboard/frontend/tests/pan-8192-bot-rules.spec.ts` (Playwright, after `npm run build`) | Write, confirm, run, cancel, pause and edit in a browser against an isolated dashboard at 1280 and 390 px, from the keyboard, and offline. |
| all | `tests/unit/cli/bot-rules.test.ts` | `pan bot rule` sends what it reads, and never switches a rule on. |
