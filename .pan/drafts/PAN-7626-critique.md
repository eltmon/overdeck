plan-digest: c1a5c3f3a7b4cfa666a657f11d272b0d1424f96aa9e5e95073f56ed3a4c17ddc

## sharpens-framing: Old-config test misses the sync read and warnings

WI-1 says the new config-file test calls `loadConfigNoMigration()` and then `loadConfigSync()` and spies only on `console.error`. The first call fills `configCache` (`src/lib/config-yaml/load.ts`, lines 393–419); with unchanged file mtimes, the second returns that cached result at lines 454–462. The test therefore cannot prove the sync loader accepts the old keys. It also cannot enforce D-2's no-warning decision because it observes errors only. The existing config loader can write a warning through `process.stderr.write` (lines 159–164), so that is a real output path. Clear the config cache between the two reads, and capture both warning and error output while asserting neither loader emits a message about the old keys.
