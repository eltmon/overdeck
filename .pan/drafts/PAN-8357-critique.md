plan-digest: 2f44ec68e27b417db6dcd51a3808af1f38e608c7acb40987c671cdce5396b63f

## blocks-the-design: Supervisor errors do not prove no prompt was submitted

The PRD treats any PTY supervisor `Error` as an echo failure before Enter (PRD lines 67–77), and WI-2 would answer the menu and call `deliver` again (lines 110–113). In `/home/eltmon/Projects/overdeck/workspaces/feature-pan-8357/src/lib/agents/delivery.ts`, lines 553–573, the strict supervisor path turns every socket or server error into the same thrown `MessageDeliveryFailed`. The supervisor writes Enter at `/home/eltmon/Projects/overdeck/workspaces/feature-pan-8357/src/lib/channels/pty-supervisor.ts`, line 564, and can then fail its submit confirmation at lines 566–584. The client can also lose its response after submission. A thrown error therefore does not establish that no turn was sent; replaying on that evidence can deliver the continue message twice. Restrict automatic replay to a failure that proves no submit occurred, and keep ambiguous supervisor outcomes on the transcript-confirmation or fail-closed path. Add a test for a supervisor error after Enter.

## blocks-the-design: The live proof bypasses pan resume

WI-3 says to invoke `prepareAutonomousAgentResumePane` and `deliverPastResumeQuestion` directly on the copied transcript (PRD lines 139–153). The reported failure is in `pan resume`, whose actual path waits for a ready signal, prepares the pane, calls `deliverResumeMessageWithTranscriptConfirmation`, and decides success from `messageDelivered` in `/home/eltmon/Projects/overdeck/workspaces/feature-pan-8357/src/lib/agents/resume.ts`, lines 647–702. The helper calls can pass while that integration still closes the pane and returns failure. Make the copied-session proof run `pan resume` or `resumeAgent` with isolated scratch state and verify its returned success and landed user record. The direct helper trials can remain as timing diagnostics.

## sharpens-framing: Check the conversation card itself

The linked `recognise-question.ac3` criterion checks that the backend returns `label: "Resume from summary"` and `recommended: true`; WI-1 names only `/home/eltmon/Projects/overdeck/workspaces/feature-pan-8357/src/lib/overdeck/__tests__/conversation-pane-choice-backend.test.ts` for the new screen (PRD lines 94–98). The card renders the label and Recommended badge separately in `/home/eltmon/Projects/overdeck/workspaces/feature-pan-8357/src/dashboard/frontend/src/components/chat/messagesTimeline/PaneChoiceCard.tsx`, lines 184–201, while its existing test uses a hand-built old choice in `/home/eltmon/Projects/overdeck/workspaces/feature-pan-8357/src/dashboard/frontend/src/components/chat/__tests__/PaneChoiceCard.test.tsx`, lines 48–82. The request asks what the dashboard shows with the new words. Add a rendered-card assertion using the parsed new-screen choice, or a dashboard screenshot, to the criterion.

```json coverage
[
  { "id": "semantic-resume-menu", "result": "covered", "item": "recognise-question" },
  { "id": "late-menu-delivery", "result": "covered", "item": "answer-late-question", "criterion": "answer-late-question.ac2" },
  { "id": "conversation-choice-card", "result": "same-as", "behavior": "conversation-card-recommends" },
  { "id": "old-word-references", "result": "gap" },
  { "id": "plain-failure-message", "result": "covered", "item": "answer-late-question" },
  { "id": "late-menu-cause-proof", "result": "gap" },
  { "id": "menu-tests", "result": "covered", "item": "recognise-question" },
  { "id": "live-copy-proof", "result": "covered", "item": "live-proof", "criterion": "live-proof.ac1" },
  { "id": "changelog-entry", "result": "covered", "item": "answer-late-question", "criterion": "answer-late-question.ac5" }
]
```

```json expected-behaviors
[
  {
    "id": "semantic-resume-menu",
    "expected": "The summary resume menu is recognized from its meaning on both the old and new screens, and other menus are left untouched.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "The menu is recognised by what it means: the option that begins with \"Resume from summary\" and is marked as recommended, together with \"Resume full session\". Both the old and the new words work. Every other menu stays untouched, as today."
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "recognise-question"
    }
  },
  {
    "id": "late-menu-delivery",
    "expected": "If the summary resume menu appears just before prompt delivery, it is answered once and the prompt is then typed.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "When delivery finds this menu (`menu-before-paste`), it is answered once and the prompt is typed after it, in place of a second blind try."
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "answer-late-question",
      "criterion": "answer-late-question.ac2"
    }
  },
  {
    "id": "old-word-references",
    "expected": "Every place that depends on the old resume menu wording is found and updated as needed.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "All places that know the old words: search for `Resume from summary`, `Don't ask me again` and `(recommended)`."
    },
    "foundBy": "critic"
  },
  {
    "id": "plain-failure-message",
    "expected": "A failed resume names the blocking menu in plain words.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "When a resume fails, the message names the menu in plain words, not only \"did not become a confirmed turn\"."
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "answer-late-question"
    }
  },
  {
    "id": "late-menu-cause-proof",
    "expected": "The reported timing explanation is checked against the log and code and supported with evidence.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "So at the one look after the ready signal the menu was not there yet; it came before the prompt was typed. (Read from the log and the code; please prove it.)"
    },
    "foundBy": "critic"
  },
  {
    "id": "menu-tests",
    "expected": "Tests cover both screen wordings in Herdr and tmux, plus a menu that appears after the first look.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "Tests with both screens as text, in Herdr and tmux, and one in which the menu appears after the first look."
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "recognise-question"
    }
  },
  {
    "id": "live-copy-proof",
    "expected": "A real session older than 100k tokens is resumed in a live proof using a copy of its transcript.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "A live proof with a real old session of more than 100k tokens: a copy, never the original transcript."
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "live-proof",
      "criterion": "live-proof.ac1"
    }
  },
  {
    "id": "changelog-entry",
    "expected": "The fix appears in the changelog.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "A changelog entry."
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "answer-late-question",
      "criterion": "answer-late-question.ac5"
    }
  }
]
```
