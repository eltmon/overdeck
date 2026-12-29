plan-digest: 52d6355197a7b72c7c7734b81736b38466cf3394e4d5a33a85b5ef008ff85d9a

## blocks-the-design: legacy Claude break becomes invisible

The plan's D-1 accepts only `apiError: connection_failed | stream_idle_timeout` and D-4 requires a `uuid` (`.pan/drafts/pan-7651.md`, lines 22 and 25). The repository's Claude connection-loss fixture has `isApiErrorMessage: true`, `error: server_error`, and the exact connection-loss text, but has neither `apiError` nor `uuid` (`tests/fixtures/claude-code-connection-lost.jsonl`, line 1). WI-2 also removes that text from the existing Deacon recovery pattern (`src/lib/cloister/deacon-api-recovery.ts`, lines 23–27). Thus a live agent on that recorded Claude format loses its existing recovery and receives no new one. Accept the exact legacy synthetic connection-loss record as a break, give it a stable identity without `uuid`, and test it alongside the newer format.

## blocks-the-design: retry count can reset before the fifth failure

D-7 counts only errors with `truncatedAfterOutput: true`, and WI-1 explicitly allows a tail with fewer than five rounds to return a lower count (`.pan/drafts/pan-7651.md`, lines 28 and 63). The chosen `readTranscriptTail` reads only the last 64 KB (`src/lib/overdeck/conversation-provider-error.ts`, lines 141–151). A continuation that fails before output is not counted at all; enough output between failures can also push earlier tries outside the tail. Either case can keep `tries` below five indefinitely, so the `gave-up` state and its Needs you entry never arrive. Count every failed continuation that Overdeck sent, including one without output, and retain or recover a complete count across large transcripts and restarts. Add both cases to `continue-service.ac4`.

## blocks-the-design: an older transcript can drive a live agent

WI-1 chooses `resolveAgentTranscriptCandidate` (`.pan/drafts/pan-7651.md`, line 63), which returns the first *existing* candidate and can fall through from a missing newest file to an older session (`src/lib/agents/transcript-resolver.ts`, lines 310–327). The repository already provides `resolveNewestTranscriptPath` expressly to prevent this (`src/lib/agents/transcript-resolver.ts`, lines 330–341), with a test where the newest file is missing but an older file exists (`src/lib/agents/__tests__/permission-prompt-start.test.ts`, lines 181–195). If that older file ends in a recent break, the service can display a false break and send a continuation into the live agent; its same-uuid recheck repeats the same mistake. Use the newest-session-only resolver and return no break while that session's file is absent. Test the older-break/newest-file-missing case.

## blocks-the-design: uncertain delivery may be repeated

WI-3 imports the usage-limit hold delivery wrapper, but D-7 reconstructs tries only from transcript errors, and D-8 releases a silent send after three minutes (`.pan/drafts/pan-7651.md`, lines 28–29 and 69–70). `messageAgent` can return `delivered: false, queuedToMail: true` (`src/lib/agents/messaging.ts`, lines 365–371), and the existing hold treats an outcome whose delivery is uncertain as final to avoid sending a second copy (`src/dashboard/server/services/usage-limit-hold.ts`, lines 491–520). With no new transcript record after an uncertain send, the proposed service can send the same continuation again, even after a restart. Specify the delivery outcome branches: retry only confirmed non-delivery; stop and surface an uncertain or queued delivery; use a stable delivery key where supported. Test the silent uncertain-delivery path.

```json coverage
[
  {"id":"agent-turn-recovers","result":"covered","item":"continue-service","criterion":"continue-service.ac1"},
  {"id":"paced-network-aware-retries","result":"covered","item":"continue-service"},
  {"id":"agents-continue-serially","result":"covered","item":"continue-service","criterion":"continue-service.ac1"},
  {"id":"agent-row-shows-connection-state","result":"covered","item":"rows-and-continue","criterion":"rows-and-continue.ac1"},
  {"id":"operator-conversation-manual","result":"covered","item":"rows-and-continue","criterion":"rows-and-continue.ac2"},
  {"id":"failed-retries-need-you-once","result":"covered","item":"continue-service","criterion":"continue-service.ac4"},
  {"id":"other-errors-retain-handling","result":"covered","item":"break-reader","criterion":"break-reader.ac2"},
  {"id":"already-resumed-is-left-alone","result":"covered","item":"continue-service","criterion":"continue-service.ac3"}
]
```

```json expected-behaviors
[
  {
    "id": "agent-turn-recovers",
    "expected": "A work, planning, or review agent whose turn ends with a broken Claude connection goes on by itself.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "Overdeck recognises a turn that ended with a broken connection, for work, planning and review agents, and lets the agent go on by itself"
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "continue-service",
      "criterion": "continue-service.ac1"
    }
  },
  {
    "id": "paced-network-aware-retries",
    "expected": "Automatic continuation starts after about 30 seconds, uses growing pauses, and waits while the network is away, including a ten-minute outage.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "first after about 30 seconds, then with growing pauses, only while the network answers"
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "continue-service"
    }
  },
  {
    "id": "agents-continue-serially",
    "expected": "When three agents lose their connections at once, Overdeck continues them one at a time.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "one agent after the other"
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "continue-service",
      "criterion": "continue-service.ac1"
    }
  },
  {
    "id": "agent-row-shows-connection-state",
    "expected": "Until an affected agent continues, its row says the Claude connection broke and it will go on by itself, instead of showing idle.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "Until then the row says what is the matter: \"Connection to Claude broke, goes on by itself\", not \"idle\"."
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "rows-and-continue",
      "criterion": "rows-and-continue.ac1"
    }
  },
  {
    "id": "operator-conversation-manual",
    "expected": "An operator conversation is never continued automatically; its row explains the broken connection and offers Continue.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "A conversation of the operator is not written to by itself; its row says it and offers \"Continue\"."
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "rows-and-continue",
      "criterion": "rows-and-continue.ac2"
    }
  },
  {
    "id": "failed-retries-need-you-once",
    "expected": "After several failed continuation attempts, Needs you reports the failure once.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "After several failed tries, \"Needs you\" says so once."
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "continue-service",
      "criterion": "continue-service.ac4"
    }
  },
  {
    "id": "other-errors-retain-handling",
    "expected": "Limit reached, signed-out, and other non-connection API errors keep their existing handling.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "Other API errors (limit reached, signed out) keep their own ways."
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "break-reader",
      "criterion": "break-reader.ac2"
    }
  },
  {
    "id": "already-resumed-is-left-alone",
    "expected": "If the affected agent goes on by itself before its scheduled continuation, Overdeck does not send another continuation.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "the agent went on by itself meanwhile"
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "continue-service",
      "criterion": "continue-service.ac3"
    }
  }
]
```
