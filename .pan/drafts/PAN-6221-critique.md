plan-digest: cafc46206d0d6ecbd281faf780878bf151c6fba1e27d8445466f21fdfcf4b7e7

## blocks-the-design: Failed writes permanently lose requests

The WI-3 callback adds a key to `.seen` before `appendCostEvent`, catches an append failure, and WI-2 still advances the transcript offset to the line just visited ([PRD](/home/eltmon/Projects/overdeck/workspaces/feature-pan-6221/.pan/drafts/PAN-6221.md), lines 182 and 221–243). `appendCostEvent` can throw while validating or appending the archive ([events.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-6221/src/lib/costs/events.ts), lines 193–203). A retry then skips that request by both key and offset. WI-2 also explicitly sets the offset to the stat size after a scan error, skipping any unread remainder. Advance `.seen` and offsets only through successfully recorded or confirmed duplicate lines; retain the last safe offset on write or scan failure. Add failure-and-retry tests.

## blocks-the-design: The flock timeout does not prevent concurrent writes

WI-4 copies the existing lock block unchanged ([PRD](/home/eltmon/Projects/overdeck/workspaces/feature-pan-6221/.pan/drafts/PAN-6221.md), line 261). That block runs `flock -x -w 30 200` and then runs Node regardless of flock's exit status ([heartbeat-hook](/home/eltmon/Projects/overdeck/workspaces/feature-pan-6221/sync-sources/hooks/heartbeat-hook), lines 100–106). When the 30-second wait expires, two hook processes can update the same `.seen` and offset map concurrently, contrary to the plan's serialization claim. Make lock acquisition conditional before invoking Node; test the timeout path.

## blocks-the-design: A final hook can leave a transcript unfinished

WI-2 stops the entire sorted pass at 4 MiB or 400 ms and relies on the next hook run to resume ([PRD](/home/eltmon/Projects/overdeck/workspaces/feature-pan-6221/.pan/drafts/PAN-6221.md), lines 73–74 and 177–183). WI-3 gives the `SubagentStop` transcript no priority over other sorted paths (lines 216–240). If the budget runs out before or inside that transcript, a finished background subagent may produce no later hook, so its remaining requests never reach the live log. Ensure `SubagentStop` drains its named transcript or schedules a continuation until its offset reaches the last complete line. Test a final hook that exceeds the budget with no later event.

## blocks-the-design: The scanner cannot enforce the stated budget

NFR-1 promises a bounded byte count and a 400 ms stop ([PRD](/home/eltmon/Projects/overdeck/workspaces/feature-pan-6221/.pan/drafts/PAN-6221.md), line 93), but WI-2 checks those limits only after complete lines (line 182). `scanJsonlLinesSync` reads 64 KiB chunks and accumulates bytes without calling the visitor until it finds a newline ([jsonl-line-scan.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-6221/src/lib/costs/jsonl-line-scan.ts), lines 42–84). One large or unfinished JSONL line can make a synchronous hook read and buffer the whole file despite either limit. Add chunk-level read and time limits, with a resumable partial-line policy, or use a bounded scanner that has them. Test an over-budget line without a newline.

## blocks-the-design: SQLite presence is not archive deduplication

D7 treats `cost_events` presence as proof that an archive line exists, and explicitly returns false when the DB is missing or a query fails ([PRD](/home/eltmon/Projects/overdeck/workspaces/feature-pan-6221/.pan/drafts/PAN-6221.md), lines 70–71 and 173–174). Yet the backfill appends the archive before writing SQLite ([cost.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-6221/src/lib/overdeck/cost.ts), lines 663–674), and the live append treats SQLite as best effort ([events.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-6221/src/lib/costs/events.ts), lines 201–211). An archive-only request followed by first-contact tailing is appended again; archive readers do not deduplicate ([events.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-6221/src/lib/costs/events.ts), lines 274–281). Make first-contact dedup account for archive-only keys as well as SQLite rows, and test a key already in `events.jsonl` but absent from `cost_events`.

## sharpens-framing: Directory read errors disappear

The existing Claude lister returns directory read failures in `errors` ([claude-code.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-6221/src/lib/runtimes/storage/claude-code.ts), lines 80–83 and 101–109). WI-2's default `listTranscripts` takes only `.transcripts` ([PRD](/home/eltmon/Projects/overdeck/workspaces/feature-pan-6221/.pan/drafts/PAN-6221.md), line 155), so a permission error silently hides a transcript while NFR-2 says per-file failures are reported. Carry listing errors into the tail result or log them, and test a non-ENOENT directory failure.
