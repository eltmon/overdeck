plan-digest: ed8a690cfd2b5dd74fa9becff6d2be64991cff431c216203bfe6840e3ca7ddc8

## blocks-the-design: A transport acknowledgment is not a confirmed turn

The PRD defines “confirmed” as `messageDelivered` for every harness ([PRD](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8371/.pan/drafts/PAN-8371.md), lines 45–46). For Codex and host harnesses, [resume.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8371/src/lib/agents/resume.ts), lines 594–611, sets that flag from `delivery.ok`; [delivery.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8371/src/lib/agents/delivery.ts), lines 1013–1028, returns `ok` without a transcript check when the harness has no Claude transcript. For ohmypi, [resume.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8371/src/lib/agents/resume.ts), lines 582–588, sets it after writing a FIFO prompt; [runtime-command.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8371/src/lib/agents/runtime-command.ts), lines 618–634, does not wait for a turn. The draft would move those files to `read/` after submission even if the agent never began a turn. Specify a turn confirmation signal for each harness before `settleSavedMail` marks files delivered; where one is unavailable, keep the files pending and report that limit.

## blocks-the-design: Account moves bypass saved mail

The PRD says account moves use the same resume delivery ([PRD](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8371/.pan/drafts/PAN-8371.md), lines 41–44), and WI-2 inserts collection at `effectiveMessage` ([PRD](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8371/.pan/drafts/PAN-8371.md), lines 120–122). [resume.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8371/src/lib/agents/resume.ts), lines 226–240, returns as soon as `ensureOnCurrentClaudeAccount` moves a live pane, before `effectiveMessage` at line 499. That resume leaves queued mail untouched, even though the plan claims it is covered. Handle saved mail in the account-move return path and add an acceptance case for that path.

## blocks-the-design: A running monitor can claim mail before confirmation

The draft leaves `pan monitor` and `drainMailOnce` unchanged while making plain `.md` files the resume queue ([PRD](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8371/.pan/drafts/PAN-8371.md), lines 55–60 and 113–121). The existing command watches the mail folder and calls the drain on each event and at startup ([monitor.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8371/src/cli/commands/monitor.ts), lines 45–73 and 90). The drain includes every `.md` file except `.pending.md`, then moves it to `read/` before emitting it ([monitor-transport.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8371/src/lib/agents/monitor-transport.ts), lines 117–160). If a monitor is running, it can take queued mail before the first resumed turn; it can also re-emit `.delivered.md` copies. Keep the command, as requested, but make its drain exclude resume-owned mail and delivered receipts or coordinate ownership so only a confirmed turn settles them.

## blocks-the-design: Keyed mail can replay after a crash

The PRD explicitly says a keyed saved message rides the unkeyed resume prompt and “after a crash between the turn and the rename it comes again” ([PRD](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8371/.pan/drafts/PAN-8371.md), lines 55–57). The existing keyed delivery door uses a two-phase marker to suppress replay ([delivery.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8371/src/lib/agents/delivery.ts), lines 725–744), and [messaging.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8371/src/lib/agents/messaging.ts), lines 230–260, keeps keyed messages off the resume kickoff for this reason. The planned `read/dedup-…` check cannot help before the rename. Design a keyed first-turn delivery or receipt that preserves the existing replay guard, and add a test for interruption after a confirmed turn but before mail settlement.

```json coverage
[
  { "id": "resume-delivers-saved-mail", "result": "same-as", "behavior": "every-resume" },
  { "id": "confirm-before-marking-delivered", "result": "same-as", "behavior": "marked-after-turn" },
  { "id": "show-message-age", "result": "covered", "item": "deliver-on-resume", "criterion": "deliver-on-resume.ac1" },
  { "id": "avoid-duplicate-delivery", "result": "same-as", "behavior": "no-second-copy" },
  { "id": "accurate-tell-response", "result": "covered", "item": "honest-mail-files", "criterion": "honest-mail-files.ac4" },
  { "id": "bound-old-mail", "result": "covered", "item": "deliver-on-resume", "criterion": "deliver-on-resume.ac3" }
]
```

```json expected-behaviors
[
  {
    "id": "show-message-age",
    "expected": "The agent sees when each saved message was written.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "An old message can be out of date: the agent sees when it was written."
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "deliver-on-resume",
      "criterion": "deliver-on-resume.ac1"
    }
  },
  {
    "id": "accurate-tell-response",
    "expected": "When `pan tell` saves a message for a stopped agent, it says: ‘saved, the agent gets it when it is resumed’.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "`pan tell` says exactly what happens: \"saved, the agent gets it when it is resumed\"."
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "honest-mail-files",
      "criterion": "honest-mail-files.ac4"
    }
  },
  {
    "id": "bound-old-mail",
    "expected": "Long accumulated mail does not flood the agent after the change; older messages remain stored.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "After the change, messages that were saved long before it do not flood an agent. Decide a limit in the plan and say what happens to older ones. No message is deleted."
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "deliver-on-resume",
      "criterion": "deliver-on-resume.ac3"
    }
  }
]
```
