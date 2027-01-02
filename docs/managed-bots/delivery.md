# Managed bot delivery

How the whole campaign of managed bots (PAN-8185) is proved: which tests go through more than one part, which evidence there is, and what nobody has tried yet.
The result is in [Managed bots: what is proved](parity.md).

**A test with a stand-in is no proof of the real service.** Each capability in the matrix stays unverified until somebody has tried it with the real thing and has written down the host, the
time, what was done and where the redacted evidence is.

**A requester is not an approver.** A requester is the person or bot a job started from, and supplies input only. An approver is the operator in person, signed in with a credential that
has `approve`. Every suite below tries to get from the one to the other, and has to fail. See [Managed bot authority](authority.md#authorization).

## The four suites

| Item | Helper | Tests | What only this suite shows |
| --- | --- | --- | --- |
| matrix | `matrixManagedBotDelivery` in `tests/integration/managed-bots/delivery-matrix.ts` | `tests/integration/managed-bots/__tests__/delivery-matrix.test.ts` | Each feature of the campaign has a capability with a passed test. A change of the product or of the reference that no row knows fails. |
| incident | `incidentManagedBotDelivery` in `tests/integration/managed-bots/delivery-incident.ts` | `tests/integration/managed-bots/__tests__/delivery-incident.test.ts` | One failed check becomes one job, one worker and one report in the thread it began in, also after a restart. Nothing pushes, merges, releases or deploys. |
| privacy | `privacyManagedBotDelivery` in `tests/integration/managed-bots/delivery-privacy.ts` | `tests/integration/managed-bots/__tests__/delivery-privacy.test.ts` | Two homes with a database each and the real encrypted channel. A mail and a calendar stay with the owner, a room gets the summary the owner wrote, and the share ends with the link. |
| journey | `JourneyManagedBotDelivery` in `src/dashboard/frontend/src/components/bots/__tests__/acceptance/delivery-journey.tsx` | `__tests__/delivery-journey.test.tsx` beside it, and `src/dashboard/frontend/tests/pan-8185-bot-journey.spec.ts` against the built server | A fresh profile without an account gets a useful preview. The phone opens the same job with its question. A link shows nothing to somebody without access, to a removed device, or after its time. |

The services in these suites are the real ones. GitHub, Slack, Google, the agents and the words of a bot are stand-ins with made-up people.

## State ownership

The suites own no state of the product. Each makes its own home, and the tables belong to the modules that the page of each feature names.

| State | Owner | Notes |
| --- | --- | --- |
| The capabilities, the live checks and the behaviors of the reference | `tests/integration/managed-bots/delivery-matrix-rows.ts` | Written by hand. One row for each thing a person can do. |
| The results of the tests, and what somebody tried live | `tests/integration/managed-bots/delivery-evidence.json` | `record-evidence.ts` writes `fixtures` from the reports. Only a person writes `live`. |
| [parity.md](parity.md) | `managedBotMatrixPage` in `delivery-matrix.ts` | Made from the two above. The matrix test fails when it is older. |
| Grants, jobs, steps and receipts | `src/lib/overdeck/managed-bot-authority-records.ts` and `managed-bot-effect-records.ts` | See [Managed bot authority](authority.md#state-ownership). |
| Rules and their runs | `src/lib/overdeck/managed-bot-automation-records.ts` | See [Managed bot automation](automation.md#state-ownership). |
| Chats, items and sent work | `managed-bot-chat-records.ts`, `managed-bot-item-records.ts`, `managed-bot-work-records.ts` in the same folder | See [chats](chats.md), [items](items.md) and [work](work.md). |

## Authorization checks

| Who tries | What they try | What they get | Suite |
| --- | --- | --- | --- |
| A person who may ask | To approve the step that their own request led to | 403 `operator-in-person` | incident, privacy |
| The session of a bot, or another agent of the same bot | To approve, or to go on after the access was taken away | 403 `operator-in-person`, or 409 `job-stopped` | incident |
| A viewer in a room | To let a mail out | 403 | privacy |
| A linked computer | To read more than the question that was handed to it, or anything after the link ended | Nothing else is sent. Later: 409 `host-not-linked` | privacy |
| The operator, with the digest of an older step, a second time, or too late | To approve | 409. Nothing is sent. | privacy |
| A teammate without a grant | To open the link of a step, an item, a job or a chat | 403, and no name or text in an answer or on the page. At `/bots` and `/m/bots` they read "You have no access to this page. Ask the person who runs this Overdeck." | journey |
| A phone that was removed | The same | 401 and the page for pairing | journey |

## Run it again

You need a checkout with its packages and no account.

1. Run the files that [the matrix names for each capability](parity.md#tests-of-each-capability), at most ten in one run, each with a JSON report: `--reporter=json --outputFile.json=<report>`.
   For Playwright, run `npm run build`, set `PLAYWRIGHT_JSON_OUTPUT_NAME=<report>` and pass `--reporter=json`.
2. Run `npx tsx tests/integration/managed-bots/record-evidence.ts <reports>`.
3. Run `npx vitest run tests/integration/managed-bots/__tests__/delivery-matrix.test.ts -u`, and read the difference of `parity.md` before you commit it.

### Record a live check

Do this with accounts and devices that are there for tests. Never use the data of a real user.

1. For `iphone`, `android`, `push` and `messages`, ask the owner of the device first. Say what will be sent, read and kept. Without their yes, do not start: the matrix refuses such an entry without
   `ownerAgreed`.
2. Do what the check says in [the list of open checks](parity.md#live-checks-that-are-open). For `push`: let a bot ask for a step while the phone is locked. The notification must name no bot and no text, and a tap
   must open that step. For `messages`: send yourself one message to the bot, and read its one answer.
3. Make the evidence free of names, addresses, numbers and sign-ins. Then add an entry to `live` in `delivery-evidence.json`. `capabilities` names only the rows that you really tried. This one passed:

```json
{ "check": "push", "capabilities": ["surfaces.notify"], "result": "passed", "host": "iOS 26.2, a test phone", "at": "2027-01-15T10:00:00Z", "operations": ["received it on the lock screen", "opened its step"], "evidence": "<where the redacted picture is>", "ownerAgreed": true }
```

4. When it fails, open an issue for the cause and record the failure with its number:

```json
{ "check": "claude-code", "capabilities": ["rules.time"], "result": "failed", "ticket": "#8460", "host": "Linux 7.0", "at": "2027-01-15T10:00:00Z", "operations": ["let a rule run at its time"], "evidence": "<where the redacted notes are>" }
```

An entry counts only for the rows it names, and of the entries for one row and check only the newest counts. So a repaired row gets a new entry, and the old one stays as history.
A row is verified live when all of its checks passed for it. A failed row shows "Failed live". That is no problem of the matrix, because parity is about the tests. An entry that names a mail
address or holds a credential does not count.

A starter job that needs a Google account or the server of a vendor also has the check `google` or `mcp-vendor`. An answer of its bot in a chat does not close that one.

### Try Claude Code behind a bot

This runs the product with your own sign-in of Claude Code and changes nothing in `~/.overdeck`. It uses your plan, so take a small model and few turns.

1. Run `npm run build`. Make a folder outside the repository, such as `~/.overdeck-trial`, with `home/` and `user/` in it. Write down the checksums of `~/.overdeck/config.yaml`,
   `~/.overdeck/projects.yaml` and `~/.claude/settings.json`, to compare them afterwards.
2. In `home/config.yaml`, set `terminal.backend: tmux` and the small model for `models.default_conversation_model` and the three `workhorses`. Set `harnesses.auto_update: false` there too, and write `auto_start = false`
   under `[startup]` in `home/cloister.toml`. Without these two, the trial can update the agent programs of this computer and start cleaners that work on all of it. In `home/projects.yaml`, add a made-up project. Plant facts
   in it that an answer has to name, and write them down before the first turn.
3. Copy the access token of Claude Code into `user/.claude/.credentials.json`, mode 600, **without the refresh token**. With it, the trial could renew the sign-in and sign your own sessions out. The
   access token ends after some hours, so copy it again each minute. Never copy anything back.
4. Start `node dist/dashboard/server.js` with an empty environment (`env -i`) and only these: `HOME=<folder>/user`, `OVERDECK_HOME=<folder>/home`, `PORT` and `API_PORT` with a free port, `HOST=127.0.0.1`,
   `OVERDECK_TMUX_SOCKET_NAME` with a name of its own, `PATH`, `SHELL` and `LANG`. Leave `OVERDECK_DISABLE_DEACON` out: with it, the dashboard stores messages and answers none.
5. For a repository, add `user_access: [gh]` to `home/config.yaml`, link `user/.config/gh` to your own, and give `user/.gitconfig` the credential helper `gh auth git-credential`. Do this before the first
   start, because the tmux server keeps the environment it began with. That sign-in reaches all your repositories, so name the one for tests in each task and approve no step that names another.
   As long as [#8469](https://github.com/eltmon/overdeck/issues/8469) is open, `GITHUB_TOKEN` has to be in the environment too, with `shell` in `user_access`.
6. Real events come with `gh webhook forward` (the extension `cli/gh-webhook`), signed with a random secret in `home/github-app/webhook-secret`, to `/api/webhooks/github`. A rule for a failed check hears
   `check_suite` and `workflow_run`, so the repository needs a workflow. A commit status is not enough.
7. Repeat what fails once, in a new chat. Look for a fault of the trial before you blame the product.
8. Afterwards stop the server, its tmux server and each `claude` whose command line names the folder. Remove the link to `gh` before you delete the folder. Compare the checksums.

## When something goes wrong

| What you see | Why | What to do |
| --- | --- | --- |
| `undocumented-change` | The product has a job, channel, app, import or agent that no row knows. | Add a row with its tests, or take the thing out. |
| `missing-from-product` | A row promises something that is gone. | Take the row out, and tell the users on the page of the feature. |
| `unproved` | A test of the row failed, or has no result. | Run it, repair what it found, and record it again. Never edit the numbers. |
| `bad-live-evidence` | An entry says too little or too much, names no row that has this check, failed without a ticket, or does not say that the owner agreed. | The message says which. Until it is right, the row stays unverified. |
| The snapshot of `parity.md` differs | The rows or the evidence changed. | Make it again with step 3. |

## What nobody has tried

On 2027-01-01 a running Claude Code worked behind bots on one Linux computer, with the model `claude-haiku-5-5` and a real repository of GitHub that is there for tests.
[parity.md](parity.md) shows each result. The notes are in [claude-code.md](../../.pan/uat/pan-8445/claude-code.md) and [forge.md](../../.pan/uat/pan-8445/forge.md).

[The open checks](parity.md#live-checks-that-are-open) say what is missing: each chat service, Google, the servers of vendors, real phones, native notifications, Messages on a Mac and two real
computers. Of GitHub, two things are open. Nobody has tried a bot that answers in an issue (`channel.github`), and no real event of a failed check (`check.failed`) has started a rule.

## Known differences

Most differences from the reference stand on the page of their feature, and [the matrix](parity.md#differences-from-the-reference) links each of them. These have no page of their own:

- **No switch for all bots.** Pause or archive each bot. A paused bot starts nothing, also not by a rule.
- **No commands in a chat.** A chat has nothing like `!new` or `!compact`. To begin with an empty session, start a new side chat. What the bot knows about the project stays.
- **No chats in the command line.** `pan bot` lists and changes bots and their rules. The chats are on the Bots page and on the phone.
- **Nothing keeps the computer awake.** A rule whose time passes while the computer sleeps runs once when it is back, if that is less than a day later. Set the energy settings of the computer
  yourself when a rule has to be on time.
