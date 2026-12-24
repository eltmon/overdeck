plan-digest: 99c31e78715634908f211c3c9df4d2acf736cac94add34f83665a60b4deca1cc

## blocks-the-design: Worker scan still reads synchronously

`src/lib/cloister/verification-worker-supervisor.ts:128-155` reads each state file synchronously, then calls `readVerificationWorkerState` (`:90-115`) to read and parse it again; finished workers also call synchronous `readResult` (`:297-302`). The draft says to read state files asynchronously, but does not require replacing these second reads or the synchronous result reads. Its timer test can pass after the first asynchronous yield while the remaining scan still blocks the main thread, violating FR-4 (`.pan/drafts/pan-7176.md:53`). Require the scan to validate each state from its one asynchronous read, read needed results asynchronously, and test that no synchronous file reader remains on the scan path. Keep the existing issue-directory and worker-state validation.

## sharpens-framing: Cache ownership across the synchronous read

`src/lib/agents/agent-state-read.ts:379-396` returns parsed `AgentState` objects to callers. The proposed synchronous cache fill could place those same objects into `stateFileCache`; the asynchronous cache hit returns a shallow copy of its cached object (`:448-453`). A caller changing a field on the synchronous result would then change later asynchronous results despite an unchanged file. The draft's `agent-state-cache.ac3` does not name which return path to mutate. Require a separate cache-owned top-level object, and make ac3 mutate a state returned by `listAgentStatesSync` before checking `listAgentStatesAsync`.

## footnote: Profile table is eight milliseconds short

The ten figures in `.pan/drafts/pan-7176.md:19-30` sum to 15,462 ms; line 16 says 15,470 ms. Correct the total or the mistaken row.
