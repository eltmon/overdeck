# Flywheel report — 2026-12-15

Loop: conv-flywheel, bound to `2026-12-13-ai-software-factory-verified-delivery-pan-6505` (project overdeck), plus operator requests made in the conversation.

## Shipped

**Overdeck book (21 of 27 merged):** PAN-6506, 6512, 6510, 6146, 4971, 2608, 6147, 6513, 6511, 6514, 6148, 630, 6515, 6516, 6149, 6518, 6517, 6520, 6522, 6519, 6521. PAN-6528 (added to the book as a PAN-6150 prerequisite) is merged and deployed.

**Operator requests:**
- Conversation view stopped live-updating until reload: PAN-6558, fixed and deployed.
- Conversation list rows show model and harness with richer meta: PAN-6564. Overdeck Anywhere UI fixes: PAN-4918.
- okf viewer section links: PAN-6566.
- Release 0.96.4: tag v0.96.4 (98ae70439c4). @overdeck/core, contracts, desktop and okf are on npm, and the GitHub Release has 11 assets. A clean npx install printed 0.96.4.
- OKF issue triage: all 11 remaining okf issues were relevant and are merged and closed (OKF-1 to 9, 13, 14). okf v0.2.0 is tagged and vendored into Overdeck (PAN-6596).

**Substrate fixes:** PAN-6532 (slow roster test), PAN-6541 (gate memory footprint), PAN-6550 (React Compiler test timeout), PAN-6567 (Playwright spec-list conflicts), PAN-6580 (CI shard load and real-time waits), PAN-6591 (close-out missed green later runs), PAN-6593 (npm publish waits for all packages together, 75 min).

## Blocked, waiting on the operator

- PAN-6150 needs the connect Worker deployed with the four Linear secrets. Lane B (PAN-6150, 6141, 6507, 6508, 6509) and the final Lane A item PAN-6523 wait behind it.
- Pipeline or agents-runtime changes that need a supervised handoff: PAN-6464, PAN-6527 (review request race), PAN-6595 (worker harness/model mismatch, and a failed Codex worker that never reports).
- PAN-6557 (setup card installs instead of showing commands) is filed; start it?
- PAN-6563 (Ollama/Basalt) is filed and deliberately not started.
- Decision: remove the lane and trigger CPU gates?
- 109 Codex conversations hold about 14 GB of memory.
- PostHog read key, so the loop can query the stream telemetry added for PAN-6558.
- Optional: install the Overdeck GitHub App on eltmon/okf, so okf approvals post as GitHub reviews.

## Notes

- `src/lib/lanes/__tests__/launch-remote.test.ts` failed once on main (cf87d7415) from shared name reservations with Math.random pinned. It passed on re-run. File it if it recurs (see state.md).
