plan-digest: cf5b3a402d7f7a14f9c9659af2d92083121d6764ee23a096450484257a178afc

## blocks-the-design: Fixed tail read ignores the row budget

The request calls for reverse chunked reads that stop when the newest window is full. [claude-transcript-reader.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-6128/src/dashboard/server/services/conversation/claude-transcript-reader.ts), lines 129–135, instead starts at `size - TRANSCRIPT_TAIL_READ_BYTES` and parses through the end; [tool-result-bounds.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-6128/src/dashboard/server/services/conversation/tool-result-bounds.ts), line 23, sets that amount to 64 MiB. The PRD, lines 36–38, expressly keeps this behavior, and `parallel-subagent-listing.ac1` only checks elapsed time for one fixture. That criterion can pass while a 190 KB window still requires parsing 64 MiB. Change D-1 and WI-1 to read backward in chunks until the row budget is met, preserving the current compaction and window semantics, and add a criterion that checks the bytes parsed for a window whose rows occupy far less than 64 MiB.

## blocks-the-design: Byte offset cursors are not a message index

The request explicitly requires a per-transcript index of message boundary offsets that updates on append. The PRD, lines 39–40, excludes it because `sequence` is a byte offset, but [parser.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-6128/src/dashboard/server/services/conversation/parser.ts), lines 162–164, assigns that offset only after parsing a record. [codex-transcript-ranges.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-6128/src/dashboard/server/services/conversation/codex-transcript-ranges.ts), lines 213–245, rescans a backward byte range for each older page. The existing stored [transcript-index.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-6128/src/dashboard/server/services/conversation/transcript-index.ts), lines 2–12 and 110–161, updates incrementally but records user-side outline rows and compactions, not every message boundary. Remove the index non-goal and specify how all needed row boundaries are indexed on append and used by subsequent windows and pages; add an append and page criterion that would fail if the index is absent.

```json coverage
[
  { "id": "fast-latest-window", "result": "same-as", "behavior": "window-from-end" },
  { "id": "indexed-later-windows", "result": "excluded", "nonGoal": "Do not add a stored or in-memory index of message offsets; a row's sequence already is its byte offset." },
  { "id": "older-pages-unchanged", "result": "covered", "item": "parallel-subagent-listing", "criterion": "parallel-subagent-listing.ac4" },
  { "id": "slow-read-feedback", "result": "covered", "item": "retry-slow-history-read", "criterion": "retry-slow-history-read.ac1" },
  { "id": "async-server-reads", "result": "covered", "item": "parallel-subagent-listing", "criterion": "parallel-subagent-listing.ac5" }
]
```

```json expected-behaviors
[
  {
    "id": "indexed-later-windows",
    "expected": "Later history windows and pages remain bounded to the requested window through a transcript index that stays current as messages append.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "Keep a per-transcript index (byte offsets of message boundaries, updated incrementally on append) so later windows and pages are O(window)."
    },
    "foundBy": "critic",
    "decision": {
      "type": "excluded",
      "reason": "NonGoal: Do not add a stored or in-memory index of message offsets; a row's sequence already is its byte offset."
    }
  },
  {
    "id": "older-pages-unchanged",
    "expected": "Paging backward with existing cursors and byte offsets returns the same older rows as before.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "Paging older rows still returns the same rows as before (regression test)."
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "parallel-subagent-listing",
      "criterion": "parallel-subagent-listing.ac4"
    }
  },
  {
    "id": "slow-read-feedback",
    "expected": "While a history read is slow, the client shows progress or retries once instead of displaying the error panel.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "While a slow read is still running, the client should show progress or retry once instead of the error panel."
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "retry-slow-history-read",
      "criterion": "retry-slow-history-read.ac1"
    }
  },
  {
    "id": "async-server-reads",
    "expected": "Transcript history reads do not block the server with synchronous file operations.",
    "basis": "explicit",
    "source": {
      "type": "request",
      "quote": "No sync file reads in server code (async only)."
    },
    "foundBy": "critic",
    "decision": {
      "type": "covered",
      "item": "parallel-subagent-listing",
      "criterion": "parallel-subagent-listing.ac5"
    }
  }
]
```
