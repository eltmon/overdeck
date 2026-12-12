plan-digest: b1b32725dababd542bb1c5137726db9c35cf436470cde5ad6c21512d64482e05

## blocks-the-design: The issues route still loads config per issue

WI-3 says one config load per request, but its proposed loop still calls `resolveProjectFromIssueSync()` for each issue ([PRD](/home/eltmon/Projects/overdeck/workspaces/feature-pan-6440/.pan/drafts/pan-6440.md), lines 439–445). That resolver calls `loadProjectsConfigSync()` itself ([projects.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-6440/src/lib/projects.ts), lines 954–965). Thus an N-issue response makes N+1 loader calls and can cross the 2-second stat window mid-loop, mixing project resolution from one config version with project metadata from the earlier snapshot. The proposed grep checks only for `getProjectSync`, so it misses this. Pass the loaded config into a resolver that uses that snapshot, and test that the loader is called once for multiple issues.

## blocks-the-design: A failed transcript stat can poison the scan cache

WI-10 caches the result after `readFileTail()` returns ([PRD](/home/eltmon/Projects/overdeck/workspaces/feature-pan-6440/.pan/drafts/pan-6440.md), lines 742–755). The existing helper catches a failed internal `stat` and returns `''` ([agent-enrichment.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-6440/src/lib/agent-enrichment.ts), lines 346–365). If the outer stat succeeds but that internal stat fails transiently, the scanner treats the empty string as a successful empty transcript and caches it under the outer file metadata. Pending questions stay hidden until that metadata changes. Make the tail helper propagate an unreadable-file failure, or return an explicit success flag, and test recovery after a transient second stat failure.

## blocks-the-design: The shared feed expires while a read is pending

WI-11 records the start time and starts another read after five seconds even when the first promise is unresolved ([PRD](/home/eltmon/Projects/overdeck/workspaces/feature-pan-6440/.pan/drafts/pan-6440.md), lines 788–811). Slow pane or transcript reads can therefore run concurrently, defeating the one-read guarantee. [concurrency.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-6440/src/lib/concurrency.ts), lines 63–93, already provides a settled-TTL promise cache that keeps an in-flight read shared regardless of age, supports a zero TTL for status-bearing failures, and can invalidate an in-flight entry on wake. Use it or give WI-11 the same pending/settled distinction; test a read held past five seconds.

## blocks-the-design: The sequencer tail drops a complete final line

The current route parses every element of `readFileSync(tx).split('\n')`, including a valid final JSONL record without a trailing newline ([backlog.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-6440/src/dashboard/server/routes/backlog.ts), lines 511–521). WI-14 always moves the last split element into `remainder` and processes only preceding lines ([PRD](/home/eltmon/Projects/overdeck/workspaces/feature-pan-6440/.pan/drafts/pan-6440.md), lines 972–979). If no more bytes arrive, that issue is never counted. Parse a complete JSON record in the remainder while retaining incomplete records for the next append; add a no-trailing-newline case.

## blocks-the-design: The sequencer tail keeps IDs from a replaced transcript

WI-14 resets only when the path changes or the new size is below its old offset ([PRD](/home/eltmon/Projects/overdeck/workspaces/feature-pan-6440/.pan/drafts/pan-6440.md), lines 961–971). Replacing a transcript at the same path with a file of equal or greater size leaves the old IDs and offset in place, so progress can count issues from a previous pass and skip the new file's prefix. The existing transcript watcher already checks device and inode to detect replacement ([full-parse-stream.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-6440/src/dashboard/server/services/full-parse-stream.ts), lines 79–96). Track that file identity in the tail, reset on replacement, and test a same-path rename with an equal-size file.

## sharpens-framing: Sequencer status retains synchronous file calls

WI-14 removes direct sync reads from the route, but that route still calls `getSequencerRunStatus()` on every poll ([backlog.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-6440/src/dashboard/server/routes/backlog.ts), lines 489–500). While a run is alive, the callee uses synchronous `getAgentState()` and `existsSync`/`statSync` ([sequencer-agent.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-6440/src/lib/backlog/sequencer-agent.ts), lines 87–105). The PRD and changelog should either include that remaining poll-path work or state that WI-14 removes only the direct manifest and transcript reads.
