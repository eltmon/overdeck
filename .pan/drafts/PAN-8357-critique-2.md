plan-digest: 596497f9694d681be99e3d00cf4aa26b4666ccca26aec38775df8b137c5816dc

## blocks-the-design: tmux retry can paste twice

D-5 treats every `MessageDeliveryFailed` as safe to retry because it occurs before Enter ([PRD](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8357/.pan/drafts/PAN-8357.md), line 73). That does not mean it occurred before typing. `sendKeys` can throw this class after `paste-buffer`: the menu check at [tmux.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8357/src/lib/tmux.ts), lines 769 and 816–828 follows one or two paste attempts. The code could not verify the paste; it cannot prove the composer has no text. The wrapper would answer a summary menu and paste the full message again. Limit automatic answer and retry to the pre-paste refusal at lines 760–766, or add an explicit failure stage and a safe post-paste recovery rule. Test both failure stages.

## blocks-the-design: delivery can race the resumed composer

The planned wait happens before the first menu look, and the delivery wrapper deliberately omits it after answering ([PRD](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8357/.pan/drafts/PAN-8357.md), lines 105–116). Yet [session-pane-choice.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8357/src/lib/session-pane-choice.ts), lines 178–185 reports success merely when the old menu is gone after 700 ms; it does not establish that Claude's composer is ready. If summary restoration still shows a transitional screen, the planned immediate delivery can lose the prompt or fail the resume. The measured 0.1 s in one copy ([PRD](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8357/.pan/drafts/PAN-8357.md), line 26) is not a readiness guarantee. After either successful menu answer, use the existing `waitForClaudeResumeSurface` ([claude-readiness.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8357/src/lib/overdeck/claude-readiness.ts), lines 221–267) and deliver only on `composer`. Test menu → transitional screen → composer.

## blocks-the-design: an unsettled supervisor pane gets blind input

D-4 continues to delivery after a 20 s unsettled result and says delivery looks for a menu ([PRD](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8357/.pan/drafts/PAN-8357.md), lines 64–76). For a resumed work or strike agent, [resume.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8357/src/lib/agents/resume.ts), lines 670–675 can select strict supervisor delivery. That path only checks for a permission prompt before posting text ([delivery.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8357/src/lib/agents/delivery.ts), lines 540–559); it does not detect the summary menu or any other choice menu. A menu arriving after the final look can therefore receive blind input, contrary to the requested late-menu behavior. Make an unsettled result fail safely on this path, or add a menu-safe supervisor delivery mechanism. Cover the unsettled → menu sequence.

## sharpens-framing: timing proof omits the first look

The PRD asserts ready-signal and menu times ([PRD](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8357/.pan/drafts/PAN-8357.md), lines 20–23). The linked `live-proof.ac1` only requires times for the ready signal and question; `live-proof.ac2` exercises the wrapper without the wait. Neither criterion must fail if the first look actually saw the menu. [resume.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8357/src/lib/agents/resume.ts), lines 647–664 confirms the look follows the signal, while [tmux.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-8357/src/lib/tmux.ts), lines 754–766 identifies the pre-paste refusal. Require the evidence to record the first look's time and screen, then the pre-paste refusal, from the same copied-session run. That would prove the claimed order rather than only the endpoints.

```json coverage
[
  { "id": "semantic-resume-menu", "result": "covered", "item": "recognise-question", "criterion": "recognise-question.ac1" },
  { "id": "late-menu-delivery", "result": "covered", "item": "answer-late-question", "criterion": "answer-late-question.ac2" },
  { "id": "conversation-card", "result": "covered", "item": "recognise-question", "criterion": "recognise-question.ac3" },
  { "id": "old-word-references", "result": "covered", "item": "recognise-question", "criterion": "recognise-question.ac5" },
  { "id": "plain-failure-message", "result": "covered", "item": "answer-late-question", "criterion": "answer-late-question.ac3" },
  { "id": "late-menu-cause-proof", "result": "same-as", "behavior": "late-menu-cause-proof" },
  { "id": "menu-tests", "result": "covered", "item": "answer-late-question", "criterion": "answer-late-question.ac1" },
  { "id": "live-copy-proof", "result": "covered", "item": "live-proof", "criterion": "live-proof.ac1" },
  { "id": "changelog-entry", "result": "covered", "item": "answer-late-question", "criterion": "answer-late-question.ac5" }
]
```

```json expected-behaviors
[
  {
    "id": "semantic-resume-menu",
    "expected": "The summary resume menu is recognized by its meaning on both the old and new screens, while every other menu remains untouched.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "The menu is recognised by what it means: the option that begins with \"Resume from summary\" and is marked as recommended, together with \"Resume full session\". Both the old and the new words work. Every other menu stays untouched, as today."
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "recognise-question",
      "criterion": "recognise-question.ac1"
    }
  },
  {
    "id": "late-menu-delivery",
    "expected": "When the summary resume menu appears just before delivery, it is answered once and the prompt is then typed.",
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
    "id": "conversation-card",
    "expected": "The dashboard conversation card recognizes the new menu words and still names the recommended choice.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "The same for conversations: check what the dashboard shows there with the new words, and that its card still names the recommended choice."
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "recognise-question",
      "criterion": "recognise-question.ac3"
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
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "recognise-question",
      "criterion": "recognise-question.ac5"
    }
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
      "item": "answer-late-question",
      "criterion": "answer-late-question.ac3"
    }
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
      "item": "answer-late-question",
      "criterion": "answer-late-question.ac1"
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
