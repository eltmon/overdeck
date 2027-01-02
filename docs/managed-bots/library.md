# Managed bot library

Ready-made jobs for managed bots, the five specialists of Overdeck, and taking over a bot from another tool (PAN-8199). The profile of a bot is in
[Managed bot identity](identity.md), who may ask and who may approve in [Managed bot authority](authority.md), its notes in
[Managed bot memory](memory.md) and its rules in [Managed bot automation](automation.md). User pages:
[Start from a ready-made job](../../configuration/bots.mdx#start-from-a-ready-made-job) and
[Take over a bot from another tool](../../configuration/bots.mdx#take-over-a-bot-from-another-tool).

**A job is a text, never a right.** A bot that is made from a job, or taken over from somewhere, can do exactly what a blank bot can do: answer, and read
the files of the projects that the operator chose. Accounts, tools, people, limits and the start of a rule are each a separate yes, in the place where they always are.

**A requester is not an approver.** A requester is the person a job started from, and may give it input. An approver is the operator with their own sign-in to
the dashboard. A chat text, a schedule, the owner of a task, a relay, the session of a bot and a worker it started are never one, and no grant is derived from
any of them. The specialists ask for a sensitive step through the same approval as every other bot.

**An import is somebody else's text.** All of it is shown before the yes, only as text. Nothing in it is run, opened or asked.

## What exists and what does not

- There are 24 starter jobs (`src/lib/managed-bots/starter-jobs.ts`) and five specialists: Flywheel, CI Doctor, Release Manager, Product Manager and Chief of
  Staff (`specialist-jobs.ts`). They ship with Overdeck and are data only. All texts were written for Overdeck.
- To look at a job asks no model. Its first result comes from records that Overdeck has on this computer. When there is nothing to show, the page shows an example and says that its facts are made up.
- A price is known only for models in the price list, and what a run costs only after a bot with that model has answered. Else the page says that nobody knows.
- Three jobs (Bug investigation, Dependency updates, Spec drafting) also have a playbook for work in several steps. The library validates it with `POST /api/playbooks/preview` and shows who would get each step, or that nobody can do
  it. It saves and starts nothing. A person saves the text as `~/.overdeck/context/playbooks/<id>.yaml` and starts it on the Playbooks page. See [Playbooks](../agent-fleets/playbooks.md).
- A bot made from a job is kept on this computer. To make one for a linked computer, open Overdeck there.
- The reports of the specialists are made from records each time and are stored nowhere. The Flywheel bot only asks for the start of a released issue. It is not the
  [Flywheel](../FLYWHEEL.md) loop, and it does not replace it.
- An import reads OpenClaw, Hermes, OpenBot and the export of Overdeck. It takes instructions, memory, the texts of skills and the times of schedules, and nothing else.
- A note without a heading has only its text as its name. When the source changes it, for example an entry in the memory of Hermes, the next import offers it as a new note, and the old one stays. Delete the old one yourself.
- **Unverified live:** the layouts of OpenClaw, Hermes and OpenBot come from their public documentation, read at the end of 2026. The tests use folders that were made up after it. No real installation, account or provider took
  part. What is not as expected is listed as left out.
- A running Claude Code did each of the 24 jobs once in a [live trial](../../.pan/uat/pan-8445/claude-code.md) (2027-01-01). The 11 jobs that need an account had none, so they only showed that the bot says what is missing.

## State ownership

The tables are in `overdeck.db`. Each has one file that writes it.

| State | Written by | Notes |
| --- | --- | --- |
| The jobs | `src/lib/managed-bots/starter-jobs.ts`, `specialist-jobs.ts` | They ship with Overdeck. An `id` never changes. Who changes a text or a need raises `version`. |
| `managed_bot_library` | `src/lib/overdeck/managed-bot-library-records.ts` | Which job and version a bot was made from, the answers, and a hash of each text as it was made. The hashes tell later what a person changed. The row is written right after the bot, because the limits of the Flywheel specialist hold for a bot with this row. |
| `managed_bot_imports` | `src/lib/overdeck/managed-bot-import-records.ts` | One row for each accepted import, with its steps. A step is written before its change and again after it. |
| `managed_bot_import_parts` | the same | What each part of a source became, with the hash of the text as the source had it. |
| `managed_bot_imported_skills` | the same | The text of imported skills: `waiting` or `accepted`. An accepted one holds the text that it replaced in `previous`. |
| The bot, its notes, its rules | `identity-directory.ts`, `memory-storage.ts`, `automation-rules.ts` | The library and the import write only through these services, so every check of theirs holds. |

Rules that the services keep:

- **Stored before answered.** An operation id counts once per host. The same request again gets the first answer, and another request with that id fails with `operation-reused`. So a double click, or a retry without an answer, makes one bot.
- **What was shown is what is saved.** An update of a job, an import, the yes to a skill and the sending of a finding each carry the digest of what was shown. Anything else answers 409 `stale-version` and changes nothing.
- **What a person changed stays.** An update replaces a text only while it is the one that the job wrote. An import says `kept` or `conflict` and waits for a choice.
- **A rule starts as a draft.** Only `enable` by the operator in person, with the digest of the preview of the rule, starts it. An imported schedule has no actions either.
- **An undo gives back what was there.** The step of an import keeps the waiting text of a skill, and an accepted text keeps the accepted one that it replaced. So a skill comes back as it was, waiting or accepted. What a
  person removed in the meantime stays away.
- **All or nothing.** When one part of an import is refused, what was saved before it is taken back, in the same way as an undo. An import that Overdeck did not finish is `interrupted` and can be undone.
- **No credential.** Files with logins and keys are not read. A line that looks like a secret is left out and named without its text. Errors, logs and telemetry hold codes and the names of routes only.

## Authorization

| Caller | Look at the jobs | Make, update | Import, accept a skill, undo, export | Report of a specialist |
| --- | --- | --- | --- | --- |
| The operator in person | yes | yes | yes | yes, for every project of the bot |
| `pan` in the operator's shell, and agents that are not isolated | yes | no | no | yes |
| A teammate with a grant for the bot | no | no | no | only the projects that they may use |
| The session of a specialist | no | no | no | its own, in the job that runs now |
| The session of another bot, a worker, a rule, a relay, a linked computer | no | no | no | no |

`admission.identify` names the caller at each call, and `administer` without a parent job is the operator in person. The routes of the library and the import have no row in `route-scopes.ts`, so they
need an `admin` credential before the service looks. To send a finding (`POST /api/managed-bots/:id/specialist`) is a request like a chat message. It goes to the agent of the issue when one works there, and it approves nothing.

The Flywheel specialist proposes `issue.start`. The operator approves each start, and the approval is checked again when it runs: an issue that is not released any more does not start.

## Limits of an import

| What | Limit | Beyond it |
| --- | --- | --- |
| Files | 3,000 | `import-too-large`, and nothing is imported |
| Folders in a folder | 6 levels | A deeper one is not entered |
| One file, all texts | 256 kB, 1 MB | the same |
| An archive | 20 MB, 100 MB unpacked | the same |
| Notes, skills, schedules | 100, 50, 50 | The rest is listed as left out |
| The text of a skill | 32 kB | It is listed as left out |

An archive is a `.zip` file. One that holds a link, a path that leads out of it or a hook that is a program is refused as a whole with `import-unsafe`. In a folder, a link ends the import when a file that is needed is one, and hooks are only named. The chats, logs and logins of the other tool are not entered.

## When something goes wrong

| What you see | What happened | What to do |
| --- | --- | --- |
| `answers-missing` | A project or an answer that the job needs is not there. Nothing was made. | Fill the field that is marked. |
| `skill-missing` | The chosen skill is not on this computer. | Install it, or leave it out. The job works without it. |
| `… is made, but not all of it` | The bot is there, and its instructions or its rule were refused. | The page says why. Write them by hand, or archive the bot. |
| A source is `missing` | No account is connected, or the bot may use none of its operations. | Follow the card: connect it, and allow only the operations that read. |
| `stale-version` | The source, the bot or the job changed after you looked. Nothing was saved. | Look again, and decide again. |
| `import-not-found`, `import-not-readable` | There is no such folder on the computer that Overdeck runs on, or it is no text. | Check the path and the tool. |
| `import-unsafe` | The source holds a link, a path that leaves it, or a hook in an archive. | Unpack it yourself, look at it, and import the folder without that. |
| `import-undone` | An import stopped in the middle and was taken back when it was sent again. | Look at the preview once more. |
| `interrupted` in the list of imports | Overdeck stopped in the middle. | **Undo**, then import again. |
| `later-import` | A newer import stands on this one. | Undo the newer one first. |
| `Could not be read now` in a report | A record was not there. Silence would look like good news. | Read the report again later. |

To stop a bot from the library, switch its rule off, pause it, or archive it, as with every other bot. Undo of an import that made the bot archives it. Undo of an import into a bot that was there gives the old texts back.

## Code

| Part | File |
| --- | --- |
| Shapes | `packages/contracts/src/managed-bot-library.ts`, `managed-bot-import.ts` |
| The jobs as data | `src/lib/managed-bots/starter-jobs.ts`, `specialist-jobs.ts`; `pan skills list` names the jobs that use a skill |
| `catalog` | `catalogManagedBotLibrary` in `src/dashboard/server/services/managed-bots/library-catalog.ts` |
| `specialists` | `specialistsManagedBotLibrary` in `library-specialists.ts`, with the tool `read_specialist_report` in `src/lib/mcp/tools-bot-tasks.ts` |
| `import` | `importManagedBotLibrary` in `library-import.ts`, with `library-import-files.ts` (folders and archives) and `library-import-read.ts` (the layouts) |
| Routes | `src/dashboard/server/routes/managed-bots.ts` |
| `gallery` | `GalleryManagedBotLibrary` in `src/dashboard/frontend/src/components/bots/library-gallery.tsx`, with `library-job.tsx`, `library-import.tsx`, `library-bot.tsx`, `library-parts.tsx` and `managedBotLibraryApi.ts` |

The pages are `/bots?view=library`, `&job=<id>` for one job, `/bots?view=import`, and `/bots?bot=<id>&view=job` for where a bot comes from. The clickable mockup is
[managed-bots-library-mockup.html](../design/managed-bots-library-mockup.html).

To add a job, add an entry to `starter-jobs.ts` with a new `id`. Write its texts yourself. Promise only what a bot can do: it reads, and it prepares. It has no shell and changes no file. `library-catalog.test.ts` checks every entry.

## Test evidence

Run from the repository root, except where noted. All of them use temporary homes, made-up people and projects, and no model.

| Item | Test | Proves |
| --- | --- | --- |
| catalog | `src/dashboard/server/services/managed-bots/__tests__/library-catalog.test.ts` | 24 jobs with a preview each; a preview names what is missing and writes nothing; one save makes one bot with its instructions and a draft, also when it is sent twice; its job is known from the start; only the operator in person; an update keeps what a person changed, and adds no account and no tool. |
| specialists | `src/dashboard/server/services/managed-bots/__tests__/library-specialists.test.ts` | Each report only from records, with its evidence and what could not be read; no project that the reader may not see; the Flywheel asks only for released issues, and the start is refused when the release was taken back; a finding that changed is not sent. |
| import | `src/dashboard/server/services/managed-bots/__tests__/library-import.test.ts` | The layouts; secrets, logins, hooks, servers and people left out with a reason; links, paths that leave the folder and archives that grow refused; a second import that finds edits; undo, also after an interruption; a replaced skill that comes back as it was after an undo, a refusal or a stop; a name file made to take long; an export and its import. |
| gallery | `src/dashboard/frontend/src/components/bots/__tests__/library-gallery.test.tsx` (from `src/dashboard/frontend`) | CI Doctor shown without a right to write, then one bot and its Home; only missing inputs asked; an import as text without a link, and nothing saved before the yes; a schedule that stays a draft; refusals, old answers and no answer. |
| all | `src/dashboard/frontend/tests/pan-8199-bot-library.spec.ts` (Playwright, after `npm run build`) | The same in a browser against an isolated dashboard at 1280 and 390 px, from the keyboard, and offline. |
