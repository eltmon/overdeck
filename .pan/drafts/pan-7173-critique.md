plan-digest: 19802498f5133f1771df21425369fe8b95c8f3ae017d30daece3ce9ba51d920d

## blocks-the-design: a later status can erase the feed row

`writeRestartStatus` replaces `restart-status.json` on every write (`src/lib/restart-status.ts`, lines 200–208). `announceNewRestart` reads only that latest status (`src/dashboard/server/services/restart-announcer.ts`, lines 280–319), then polls every 15 s after bootstrap (lines 338–355). The append-only restart event journal already exists (`src/lib/restart-status.ts`, lines 200–230), but the announcer does not consume it. If a failed `--green` is followed by another reload before the next poll, the new status replaces the failure and the promised “No green build was deployed” row never appears. Have the announcer consume unannounced journal entries, or give this failure another durable feed route; add a test with two status writes before one announcement pass.

## sharpens-framing: 34 seconds is per check

FR-1 and the xBRIEF say both `resolveGreenTarget` and `recheckGreenTarget` retry. The first runs before the lock (`src/cli/commands/reload.ts`, lines 365–389); the second runs after it (`src/cli/commands/reload.ts`, lines 409–420). Each can spend 3 × 8 s plus 2 × 5 s, so the version reads can consume about 68 s in one command. NFR-2 and the documentation acceptance criterion call 34 s the worst case or maximum without saying it is per check. State “34 s per version check, up to about 68 s across both checks,” with allowance for scheduling overhead.
