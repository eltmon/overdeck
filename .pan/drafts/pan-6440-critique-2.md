plan-digest: ae9189c9435591f94f07449cb8884e169badb235106189c27233927c05dc1f67

## blocks-the-design: sequencer reads can cross runs

WI-14 specifies one global `sequencerRead` promise and reuses it without checking `tx` (`.pan/drafts/pan-6440.md`, lines 1034–1037). The route resolves the transcript on each poll (`src/dashboard/server/routes/backlog.ts`, lines 509–513), and `resolvePiSessionPath()` selects the newest session file (`src/lib/agents/transcript-resolver.ts`, lines 193–197; `src/lib/runtimes/storage/pi.ts`, lines 57–61). If a new sequencer run starts while a read of the previous transcript is pending, the new poll awaits the old promise and reports the old run's processed IDs. The planned same-path concurrency test (PRD lines 1049–1051) cannot catch this.

Make the in-flight read path-aware. Keep tail state isolated by path or serialize reads when the path changes, and add a test that switches the resolver to a new transcript while the old read is pending. The new poll must count only the new transcript.
