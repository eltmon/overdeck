# Managed bot upkeep

What a managed bot may spend, how it looks around for the next step, and how it tidies its memory (PAN-8193). The profile of a bot is in
[Managed bot identity](identity.md), who may ask and who may approve in [Managed bot authority](authority.md), its notes in
[Managed bot memory](memory.md) and its rules in [Managed bot automation](automation.md). User pages:
[The budget of a managed bot](../../features/costs.mdx#the-budget-of-a-managed-bot),
[Let the bot tidy its memory](../../configuration/memory.mdx#let-the-bot-tidy-its-memory) and
[Let the bot look around](../../features/conversations.mdx#let-the-bot-look-around).

**The bot proposes, the operator decides.** Nothing here gives a bot a right it did not have. No suggestion, no tidied note and no higher budget
approves the work of the bot: each of them only ever answers the operator, and every step that needs consent still needs it.

**A requester is not an approver.** A requester is the person a job started from. An approver is the operator with their own sign-in to the dashboard.
A chat text, a schedule, the owner of a task, a relay, the session of a bot and a worker it started are never one, and no grant is derived from any of them.

## What exists and what does not

- The ledger is the one of Overdeck (`cost_events`). Amounts are its prices, also when a subscription pays. An estimate of what another model would have
  cost (PAN-8211) is never counted.
- An actual amount nobody knows is `null` and shown as unknown. Until then the estimate that was set aside counts against the ceiling.
- Receipts come a few seconds after a call. So the last call of a turn can go over a ceiling, and the next turn then finds nothing left.
- With a ceiling, work that nobody waits for starts only where the cost is heard in time: on this computer, with Claude Code, and with a model that has a price. A
  person who writes to the bot still gets an answer elsewhere, and its cost is counted as unknown.
- The cost of the work agent of an issue is that of the issue, not of the bot that started it. An external A2A helper of a worker leaves no receipt here.
- There is no queue for each target (PAN-8212) yet. A turn that waits has nothing set aside. The amount is set aside right before the launch.
- Looking around and tidying work for a Claude Code bot of this computer only, because the model is asked without any tool, and Overdeck can promise that only there.
- Looking around reads what Overdeck already has on this computer: items, steps that wait, issues, and pull requests with their checks. It asks no web
  service. A GitLab repository, or a GitHub repository that is not read here, gives `some-sources-unread`. So does an
  open pull request whose checks were never read.
- The memory facts of a repository (`.overdeck/memory/`) are not tidied. They are files in Git with a review of their own. `handleMemoryFacts` in `routes/memory-facts.ts` lists the
  project facts of the bots beside them, from the same store, so a tidied fact is changed there as well.
- The assistants in `BotRow.tsx` are programs of somebody else that signed in to Overdeck. They have no memory here, so there is nothing to tidy. The sections are on the page
  of a managed bot, **Budget and upkeep**.
- A cut-off model call, or a turn that the limit of the account ended, can have cost something without a receipt. It is counted as unknown.
- **Unverified live:** no gateway took part, and no ceiling on a cost that is known. The tests use a fake model, made-up receipts and local records. In a [live trial](../../.pan/uat/pan-8445/claude-code.md)
  (2027-01-01) with a real model, a turn waited at the budget of the day and went on after it was raised, one look made one suggestion, and tidying proposed one change that was accepted and undone.
  The cost of each turn of the bots was unknown there.

## State ownership

The tables are in `overdeck.db`. Each has one file that writes it.

| State | Written by | Notes |
| --- | --- | --- |
| `managed_bot_budgets` | `src/lib/overdeck/managed-bot-spend-records.ts` | Every version of a budget. The newest counts. |
| `managed_bot_spend`, `managed_bot_spend_agents` | the same | One row for each try of a turn, a worker or a question, written before it starts, with what is set aside, and the sessions that ran it. |
| What was really spent | `cost_events`, through `src/lib/overdeck/cost.ts` | Never copied. A receipt belongs to a row by its session and its time. |
| `managed_bot_upkeep` | `src/lib/overdeck/managed-bot-upkeep-records.ts` | The settings of `look` and of `tidy` with their version, and the next time. |
| `managed_bot_upkeep_runs` | the same | One row for each time it was tried, with why no model was asked. |
| `managed_bot_next_steps` | the same | One suggestion for each source, with its revision and what the operator decided. |
| `managed_bot_tidy_changes` | `src/lib/overdeck/managed-bot-tidy-records.ts` | One change of one note, with the revision it was made for. Its new text is dropped when somebody has decided. |
| `managed_bot_tidy_seen` | the same | How each part of the memory looked when a model was last asked about it. |
| The notes | `src/lib/overdeck/managed-bot-memory-records.ts` | Tidying changes a note only through this store, so each change is a revision with a history. |

Rules the stores and the drivers keep:

- **Stored before answered.** An operation id counts once per host and bot. With other content it fails with `operation-reused`. A change names the version it was made for, else 409
  `stale-revision` or `stale-version`.
- **One amount, one owner.** `admit` looks at the day, the month and what runs, and sets the amount aside in one transaction. The same try again gets the same row. Its key
  is the message or task with its attempt.
- **A reset starts nothing by itself.** The driver of what waits asks again, and checks first that the person may still ask for it.
- **One question, no tools.** `upkeep-model.ts` makes one call without tools, within at most $0.50 or the amount of a turn, whichever is less. Its answer is data: it has to fit a schema.
- **Nothing new, no question.** A suggestion is kept for each source and revision. A dismissed one stays away until the revision changes; for a check that is the commit. A part of the
  memory is asked about again only when a note changed or the operator wrote something.
- **Missed times make one run.** The time moves on in the same step that starts it. While the bot works, tidying waits and stays due. A time that comes during another run stays due until that has ended.
- **A run costs the sum of its questions.** When the cost of one of them is unknown, so is that of the run.
- **Parts do not mix.** Each project and the private notes of the operator are separate questions. The instructions and the private notes of a teammate are in none.
  A new note comes only from what the operator wrote in a chat with the bot alone, and only into their own private notes.
- **The newer text wins.** A proposal is saved only while the note has the revision it was made for, and a removed duplicate only while the one that stays is unchanged. An undo is refused when the note
  has changed since. A rejected or undone change is not proposed again.
- **Only word for word duplicates go without a question,** and only when the settings allow it. No model takes part. A note the operator kept or brought back is not taken away that way.
- **No credential.** What looks like one is hidden before a model reads it, and a text that holds one is no proposal. Logs, errors and telemetry hold codes and ids only.

## Authorization

| Caller | Budget and spending | Suggestions | Tidying |
| --- | --- | --- | --- |
| The operator in person | reads, changes | reads, switches on, decides | reads, switches on, decides, undoes |
| `pan` in the operator's shell, and agents that are not isolated | reads | reads | nothing: it shows private notes |
| A teammate with a grant | nothing | nothing | nothing |
| The session of a bot, its workers, a rule, a relay | nothing | nothing | nothing |

`admission.identify` names the caller at each call, and `administer` without a parent job is the operator in person. "Start" on a suggestion sends a fixed sentence with the address of the
source as the message of the operator. The bot then works with the rights it has in any chat.

## When something goes wrong

| What you see | What happened | What to do |
| --- | --- | --- |
| `budget-reached` | Less is left than one turn needs. | Wait for the reset, or raise the budget. |
| `budget-busy` | As many turns run as may run at once. | Nothing. It is tried again. |
| `budget-not-enforceable` | There is a ceiling, and the cost would not be heard in time. | Use Claude Code on this computer with a model that has a price, or take the ceiling away. |
| `budget-stopped` on a turn | It used its amount, and nothing was left. | Raise the budget, and send the message again. |
| `bot-paused`, `host-offline`, `runtime-not-read-only`, `other-computer` | The time was skipped. No model was asked. | Remove the cause. |
| `bot-busy` | The bot was working. | Nothing. Tidying is tried again when it is idle. |
| `some-failed` | For one part of the memory the model gave no usable answer. The other parts were asked. | Nothing. That part is asked about again the next time. |
| `interrupted` | The server stopped in the middle. | Nothing. The next time looks again. Or start it by hand. |
| `outdated`, `changed-since` | The note was changed meanwhile. Nothing was saved. | Read the note. Tidy again if it is still worth it. |
| Nothing runs at its time | A second dashboard on the home does not sweep the schedules. | Start the primary one. |

To stop it all, pause or archive the bot, or switch each part off. What was saved stays, and each change can still be undone while the bot is not archived.

## Code

| Part | File |
| --- | --- |
| Shapes and limits | `packages/contracts/src/managed-bot-limits.ts`, `managed-bot-look.ts`, `managed-bot-tidy.ts` |
| `limits` | `src/dashboard/server/services/managed-bots/upkeep-limits.ts`; asked by `chats-resume.ts`, `automation-runs.ts`, `work-supervise.ts` and `upkeep-runs.ts` |
| `suggest` | `src/dashboard/server/services/managed-bots/upkeep-suggest.ts` |
| `tidy` | `src/dashboard/server/services/managed-bots/upkeep-tidy.ts` |
| The clock and the runs of both | `src/dashboard/server/services/managed-bots/upkeep-runs.ts`, as a beat of `conversation-schedule-service.ts`, added in `src/dashboard/server/main.ts` |
| The one question | `src/dashboard/server/services/managed-bots/upkeep-model.ts` |
| Routes | `src/dashboard/server/routes/managed-bots.ts`, and `GET /api/costs/managed-bots` in `routes/costs.ts` |
| The page | `src/dashboard/frontend/src/components/bots/upkeep-page.tsx` with `upkeep-budget.tsx`, `upkeep-look.tsx`, `upkeep-tidy.tsx` and `managedBotUpkeepApi.ts` |

The clickable mockup is [managed-bots-upkeep-mockup.html](../design/managed-bots-upkeep-mockup.html).

## Test evidence

Run from the repository root, except where noted. All of them use temporary homes, made-up people and a fake model.

| Item | Test | Proves |
| --- | --- | --- |
| limits | `src/dashboard/server/services/managed-bots/__tests__/upkeep-limits.test.ts` | One of two launches gets the last allowance, and a repeated try takes it once; a replayed receipt counts once and a late one for its own turn; what has no receipt is shown as unknown and still counts; work waits at the limit, says why, and goes on after the reset only for who may still ask; a turn and a worker are stopped when nothing is left. |
| limits | `src/dashboard/frontend/src/components/bots/__tests__/upkeep-budget.test.tsx` (from `src/dashboard/frontend`) | The same on the page; a change by somebody else is not overwritten; who may only read gets no form. |
| suggest | `src/dashboard/server/services/managed-bots/__tests__/upkeep-suggest.test.ts` | One suggestion for a failure that repeats, dismissed until there is a new commit; no tool, no message, no file; no title or link from the model; a paused bot, an offline computer, another runtime and a used-up budget each skip with a reason; the next four times on the clock of the zone; one run for all missed times. |
| suggest | `src/dashboard/frontend/src/components/bots/__tests__/upkeep-look.test.tsx` (from `src/dashboard/frontend`) | Off until somebody saw the times and the cost; each suggestion with its source; an unsafe link is no link. |
| tidy | `src/dashboard/server/services/managed-bots/__tests__/upkeep-tidy.test.ts` | No model on a day without anything new; a saved change shows its text before and after, and an undo brings the old one back in the same part; no text crosses from one part to another; an edit by the owner wins during a run, before a yes and before an undo; no bot, teammate or budget decides. |
| tidy | `src/dashboard/frontend/src/components/bots/__tests__/upkeep-tidy.test.tsx` (from `src/dashboard/frontend`) | The same on the page; off at first; not loaded for somebody who may not decide. |
| all | `src/dashboard/frontend/tests/pan-8193-bot-upkeep.spec.ts` (Playwright, after `npm run build`) | Budget, suggestions and tidying in a browser against an isolated dashboard at 1280 and 390 px, from the keyboard, and offline. |
