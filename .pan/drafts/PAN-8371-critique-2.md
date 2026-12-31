plan-digest: 059a2014f0c27c0ec0240b8b63b63958545609869f04a6c4108f086ab5e4ab8f

## blocks-the-design: Muse resumes wait for the wrong signal

The draft's `deliver-on-resume.ac1` promises every harness but names no Muse test. A normal Muse resume selects `resume-saved` in `src/lib/agents/resume-spawn-plan.ts:64-68`. Muse has `readinessKind: "muse-tui-prompt"` in `packages/contracts/src/harness-behavior.ts:275-285`, yet `resume.ts:581-660` sends it to the last branch, which waits for `ready.json` through `waitForReadySignal`. That file is cleared at `resume.ts:375`; Muse's own readiness uses `waitForPromptReady` in `src/lib/runtimes/muse.ts:42-45`. The prompt never gets submitted on this path, so adding mail at `effectiveMessage` cannot deliver it. Give Muse its own readiness and delivery branch, and make a saved-mail resume test for Muse part of `deliver-on-resume.ac1`.

## blocks-the-design: A live acknowledgment can retire undelivered mail

WI-4 says `retireSavedCopies` moves a saved file to `read/<stem>.delivered.md` whenever `messageAgent` returns `delivered` (`.pan/drafts/PAN-8371.md:233-235`). For Codex app-server, `src/lib/agents/messaging.ts:687-698` sets `delivered` from `delivery.ok`; the general keyed and non-Claude path explicitly returns `confirmed: false` at `messaging.ts:859-885`. The PRD itself says an accepted send is no proof of an agent turn (`.pan/drafts/PAN-8371.md:45-49`). If that live send is accepted but the agent never answers, the saved copy becomes a delivered receipt and the next resume skips it. Retire it only after a confirmed turn, or keep it in an in-flight state until the same transcript proof succeeds. Test an accepted live send without an answer.

## blocks-the-design: A direct resume can replay the same text

WI-2 leaves a saved file in `mail/` when its trimmed text equals `callerMessage` (`.pan/drafts/PAN-8371.md:126-129`), and WI-4 retires copies only in `messageAgent` after a live send (`.pan/drafts/PAN-8371.md:233-235`). The dashboard passes its message directly to `resumeAgent` in `src/dashboard/server/routes/agents/lifecycle-restart.ts:104-109`. If that message equals a saved one, the first resume delivers the caller's text while skipping the file; no `messageAgent` retirement runs. The next resume includes that file and sends the text again. Include the matching saved file in the resume batch for confirmation, or retire it after confirming the direct resume turn. Add the dashboard resume with matching text to `no-second-copy.ac3`.

## blocks-the-design: The held-mail command can hide held mail

The draft tells the agent to run `pan inbox <agent> --unsent --limit <held files in total>` to read older messages (`.pan/drafts/PAN-8371.md:150-163`). It also says `--unsent` includes plain and `sending/` files. The existing inbox takes the most recent `limit` entries after sorting (`src/lib/agents/monitor-transport.ts:172-186`), and WI-2 does not specify a different limit rule. With three held files and ten newer unsent files, `--limit 3` shows three newer files and none of the held ones. Make the suggested command select held files specifically, or list all unsent files without a count that can exclude the older entries. Test that the command printed in the prompt actually displays the held files alongside a full current batch.

## blocks-the-design: The tell promise misses the ten-message limit

WI-1 makes `pan tell` say the agent “gets it when it is resumed,” adding a caveat only for seven days (`.pan/drafts/PAN-8371.md:92-97`). D-4 and D-5 hold all but the ten newest messages and show only a count of the held ones (`.pan/drafts/PAN-8371.md:52-55`). If eleven messages are saved before a resume, the sender of the oldest gets a delivery promise although that message's text is never placed in a resume turn. State the ten-message outcome in the tell response, or use bounded later turns so the promise remains true. Cover this in `honest-mail-files.ac4`.

## footnote: The old-mail coverage link points to the crash case

`plan.metadata.expectedBehaviors` links `bound-old-mail` to `deliver-on-resume.ac3`, whose criterion is about a crash after an answered turn. The actual age and count criterion is `saved-mail-store.ac2`. Point the metadata entry to `saved-mail-store.ac2` so its acceptance link checks the result it claims.

```json coverage
[
  { "id": "resume-delivers-saved-mail", "result": "same-as", "behavior": "every-resume" },
  { "id": "show-message-age", "result": "same-as", "behavior": "show-message-age" },
  { "id": "avoid-duplicate-delivery", "result": "same-as", "behavior": "no-second-copy" },
  { "id": "accurate-tell-response", "result": "same-as", "behavior": "accurate-tell-response" },
  { "id": "bound-old-mail", "result": "same-as", "behavior": "bound-old-mail" },
  { "id": "retain-monitor-command", "result": "covered", "item": "saved-mail-store", "criterion": "saved-mail-store.ac4" },
  { "id": "regression-tests", "result": "covered", "item": "deliver-on-resume", "criterion": "deliver-on-resume.ac1" },
  { "id": "mail-docs-and-changelog", "result": "covered", "item": "deliver-on-resume" }
]
```

```json expected-behaviors
[
  {
    "id": "retain-monitor-command",
    "expected": "The plan says whether `pan monitor` remains useful, and this change does not remove the command.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "If `pan monitor` has no use any more, say so in the plan. Do not remove it here."
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "saved-mail-store",
      "criterion": "saved-mail-store.ac4"
    }
  },
  {
    "id": "regression-tests",
    "expected": "Tests demonstrate the saved-message failure on main and pass with the change.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "Tests that fail on main, the docs that describe the mail folder, and a changelog entry."
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "deliver-on-resume",
      "criterion": "deliver-on-resume.ac1"
    }
  },
  {
    "id": "mail-docs-and-changelog",
    "expected": "Documentation of the mail folder reflects the new behavior, and a changelog entry records it.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "Tests that fail on main, the docs that describe the mail folder, and a changelog entry."
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "deliver-on-resume"
    }
  }
]
```
