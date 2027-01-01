# Managed bot memory, skills and tools

The instructions of a managed bot, what it remembers, and which skills and connected tools it can use (PAN-8189). The profile
is in [Managed bot identity](identity.md), who may ask and approve in [Managed bot authority](authority.md), and what carries a
message in [Managed bot chats](chats.md). User pages: [Memory of a managed bot](../../configuration/memory.mdx#memory-of-a-managed-bot)
and [What a bot knows and can use](../../features/conversations.mdx#what-a-bot-knows-and-can-use).

**Three kinds of text.** `instructions` is one text per bot. The operator writes it, and every session is told it. A `private` note belongs
to one person and is told only in a chat with that person alone. A `project` fact is for everybody who may ask the bot about that project.
Only the instructions tell the bot what to do. Notes, tool answers and tool descriptions are quoted as information.

**A requester is not an approver.** A requester is the person a job started from: they give the bot its input. An approver is the operator in
person. No text, note, suggestion, skill, tool answer, schedule, relay identity or parent agent makes an approver. A bot can only suggest a note
and ask for a step.

## What exists and what does not

- A note counts from the next start of a session. The chat driver compares what a session was told with what it would be told now, between
  two turns, and starts it again when that changed. What the bot said before stays in the history of the chat.
- Everybody who may ask a bot can get it to repeat its instructions. The page says so.
- A deleted note is in no search and no session. Its old versions stay on the disk so that it can be brought back. Nothing erases them yet.
- The page does not show the operator the private notes of a teammate. The operator owns the disk they are on.
- The notes of a bot on a linked computer stay on the computer that keeps its profile. The text goes with each message. The issue asked for them
  on the host of the bot. They stay with the profile so that there is one owner and no copy to delete. An older Overdeck over there answers
  `host-too-old` when the bot has notes.
- Connected tools and suggestions work for bots of this computer only. The bot of a linked computer reads skills there.
- A connected tool is an operation of an MCP server with a web address, from `mcp_servers` of the project or from a skill pack that is on for it. A
  server that is a program on this computer is not offered, and neither is one that a harness signed in to with OAuth.
- Google, Composio and the MCP servers of this computer are sources of tools too, each connected for one bot ([Accounts and apps](apps.md)). Their operations go through
  the same grants, steps and checks.
- The bot reads skills as text (`read_bot_skill`). It has no shell, so a step of a skill that runs a command does not work.
- After the operator approves a call, nothing wakes the bot. It reads the answer when it calls again with the same operation id. Answers are
  kept for 24 hours.
- **Hand off now** of the Session Vault refuses the conversation of a managed bot. The automatic backup still saves its transcript, and whoever continues
  that copy on another computer has a plain conversation, without the limits of the bot.
- A teammate cannot read the bot directory, so no button leads them to the page. The routes answer them.
- No live vendor took part in a test. The vendor is an MCP server of the test on this computer, so real vendors are **unverified**. In a [live trial](../../.pan/uat/pan-8445/claude-code.md) (2027-01-01), a running Claude Code called
  such a server, lost the tool when it was taken away, and knew its facts in a new chat.

## State ownership

| State | Owner | Notes |
| --- | --- | --- |
| The text of a note | `<OVERDECK_HOME>/managed-bot-memory/<bot>/<note>/<file>.md`, written by `src/lib/overdeck/managed-bot-memory-records.ts` | One file for each revision, never written again. A file whose hash is not the stored one is not used. |
| `managed_bot_memory` | the same | Which file counts, the kind, the project, the reader, the revision. |
| `managed_bot_memory_revisions` | the same | Who changed what, when and from which revision, without the text. Triggers refuse an update and a delete. |
| What a session is told | `<OVERDECK_HOME>/managed-bot-memory/<bot>/launch/`, written by `src/lib/overdeck/managed-bot-context.ts` | Made again at each launch. `managed_bot_launch_contexts` keeps its hash, and `managed_bot_host_contexts` the text that came from another computer. |
| `managed_bot_accounts` | `src/lib/overdeck/managed-bot-ability-records.ts` | An opaque id for each server and credential, as a salted fingerprint. Another credential or address is another account. |
| `managed_bot_tool_grants` | the same | One operation of one account, for one bot and one project, with the description the operator read. |
| `managed_bot_tool_results` | the same | The quoted answer of a step, for 24 hours. |
| `managed_bot_suggestions` | the same | At most 20 for a bot. The text goes when a person has decided. |
| Skills | the skill folders and packs of the computer; `src/lib/skill-overrides/skill-text.ts` reads them | The profile holds names only. |
| Credentials | the secrets file of the project, or the key of the skill pack | Read for each call. No table, file, answer, log or receipt of the bots holds one. |

The folder `managed-bot-memory/` is on the read-deny list of every isolated agent. Rules the stores keep:

- **Stored before answered.** The file is on the disk and the revision in the database before the answer.
- **A change names its revision.** Another one fails with `stale-revision`, and the page shows both texts.
- **One operation, one result**, by host, bot and operation id. With other content it fails with `operation-reused`.
- **No credential in a note.** Text that looks like one (`redactSensitiveText`) is refused with `looks-like-a-credential`, and the answer does not
  repeat it. The check knows patterns. A password in the middle of a sentence passes it.

## Authorization

| Caller | Read | Write a note, decide a suggestion | Allow or take away a tool |
| --- | --- | --- | --- |
| Operator in person | instructions, all facts, their own private notes | yes | yes |
| Internal token (CLI, agents that are not isolated) | instructions and facts | no | no |
| Teammate with a grant | instructions, the facts of projects they may use, their own private notes | their own private notes | no |
| Session of a managed bot that works for an outside caller (PAN-8206) | its own skills and no tools; the instructions and facts as the text of its launch | no | no |
| Session of a managed bot | its own skills and tools; its notes only as the text of its launch | suggests only | no |

The history of a note is read by whoever may change it. A note that the caller may not read gets the 404 of one that does not exist.

**When access is checked.** Nothing is handed to a session for later use. `managedBotJobAccess` and the grant are read at each question and at each call:

1. The bot asks for a call: `POST /api/managed-bots/effects`, action `tool.call`, the id of the grant as the resource.
2. The executor in `memory-abilities.ts` refuses it when there is no grant for this bot and the project of this job (`tool-not-allowed`), when the server is gone or has
   another credential (`account-missing`), or when the job has no steps left (`job-full`). Each refusal says what a person can do.
3. An operation that can change something waits for the operator each time. The operator may let the bot call by itself only what the server marks as
   read-only, and `gmail_draft`, whose result nobody else gets (`staysPrivate`, [apps.md](apps.md)). At a vendor with an owner that draft asks as well. That mark is the word of the vendor.
4. Right before the call the grant and the account are read again, and the server is asked for its tools. A description that has changed since
   the operator read it ends the step.
5. Overdeck makes the call (`src/lib/mcp/remote-tools.ts`). It follows no redirect. The credential is taken out of the answer, and the answer is quoted.

A change of a grant goes to the Activity feed with the bot, operation, vendor, account and project. A grant alone never writes. When the vendor has
one writer, `clearWrite` refuses every other bot, and each call of the owner waits for the operator ([One writer for a vendor](../agent-fleets/owner.md)).

## Rules of the page

- **A changed text goes only after a yes.** Escape, Cancel, another form and **Back to Bots** ask. On other ways out the text stays in memory
  (`memory-drafts.ts`), and its form is open again on the way back. The browser asks before the window closes. An unchanged form closes at once.
- **A change closes only its own form,** and the page stays where it is. The keyboard goes on at the note that was saved, at the next row after a
  row is gone, or at the heading of the section. It moves only when the button that had it is gone.
- **Nothing moves by itself.** Notes keep the order they had when the page was opened. A later suggestion, a failed read and "Saved" are said in a
  line that lies over the page and stays in view. The text for the bot has one height, and the text before stays until the new one is there.

## Recovery

| What you see | What happened | What to do |
| --- | --- | --- |
| `stale-revision` | Somebody was faster. | The page shows the difference. Save again, or cancel. |
| `instructions-damaged`; the bot does not start | The file of the instructions is missing or was changed outside Overdeck. | Write them again, or restore an older version. |
| `account-missing` | The key was renewed, or the server is gone. | **Reconnect** on the page of the bot. |
| `signed-out` | The vendor refused the key. | Renew it where the server is set up, then **Load again**. |
| `tool-changed`, or "has changed this tool" | The vendor describes the operation in another way now. | Take it away, read it and allow it again. |
| A step is `unknown` | The call went out and no answer came. | Look at the vendor. Overdeck does not repeat it. |

## Code

| Part | File |
| --- | --- |
| Shapes and limits | `packages/contracts/src/managed-bot-memory.ts`, `managed-bot-abilities.ts` |
| Notes: store, and who reads and writes | `src/lib/overdeck/managed-bot-memory-records.ts`, `src/dashboard/server/services/managed-bots/memory-storage.ts` |
| What a session is told | `src/lib/overdeck/managed-bot-context.ts` |
| Skills, tools, suggestions | `src/dashboard/server/services/managed-bots/memory-abilities.ts`, `src/lib/overdeck/managed-bot-ability-records.ts` |
| Client for the server of a vendor | `src/lib/mcp/remote-tools.ts` |
| MCP tools of a bot's session | `src/lib/mcp/tools-bot-tasks.ts`, audience `managed-bot` |
| Routes | `src/dashboard/server/routes/managed-bots.ts`; the fence for a bot's session is in `src/dashboard/server/isolated-agent-fence.ts` |
| Page | `src/dashboard/frontend/src/components/bots/memory-editor.tsx`, `memory-tools.tsx`, `memory-section.tsx`, `memory-drafts.ts`, `NoteDiff.tsx`, `managedBotMemoryApi.ts` |
| Facts on the Knowledge page | `sharedManagedBotFacts` in `memory-storage.ts` |

The clickable mockup is [managed-bots-memory-mockup.html](../design/managed-bots-memory-mockup.html).

## Test evidence

Run from the repository root, except where noted. All of them use temporary homes, made-up people and made-up keys.

| Item | Test | Proves |
| --- | --- | --- |
| storage | `src/dashboard/server/services/managed-bots/__tests__/memory-storage.test.ts` | A changed fact is in a new chat of its project after a restart; a private note reaches nobody else and no chat with others; revisions, undo, deletion, stale and repeated changes; a damaged file is not used. |
| storage | `src/lib/overdeck/__tests__/conversation-runtime-launch.test.ts` | Every launch of a bot's session has its text and its boundary. |
| abilities | `src/dashboard/server/services/managed-bots/__tests__/memory-abilities.test.ts` | A tool that was taken away, another key and a missing server stop the next call of a running chat; no list, answer or table holds the key; a hostile issue stays quoted and changes no memory, skill or grant, also when the bot obeys it; a call that can change something runs once, after the operator's yes; suggestions. |
| abilities | `src/lib/mcp/__tests__/remote-tools.test.ts` | No redirect gets the key; the key is taken out of answers; a refused call is told apart from one that may have counted. |
| abilities | `tests/unit/lib/mcp/visibility.test.ts`, `src/dashboard/server/__tests__/isolated-agent-fence.test.ts` | A bot's session lists its four tools and no other, and reaches no route that grants something. |
| abilities | `src/dashboard/server/__tests__/vault-setup-routes.test.ts` | **Hand off now** refuses the conversation of a bot. |
| editor | `src/dashboard/frontend/src/components/bots/__tests__/memory-editor.test.tsx` (from `src/dashboard/frontend`) | The attributed difference and the restore; the view of a member; a deleted note leaves the search and the preview; reconnecting without a credential; drafts that outlive a faster change, a search and another page; the question before one is dropped; the order of the notes and the place of the keyboard; empty and error states. |
| editor | `src/dashboard/frontend/tests/pan-8189-managed-bot-memory.spec.ts` (Playwright, after `npm run build`) | The same in a browser against an isolated dashboard at 1280 and 390 px, from the keyboard, and offline. At 1440 and 390 px it also measures that the field, the page and the buttons do not move when a suggestion, a failed read, a list of tools or another preview arrives, and after a save and a delete. |
