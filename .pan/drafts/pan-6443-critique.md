plan-digest: 95716df1b909b37c7b01b5648fd78ef15f6d34a3ab7bf1e1480359143d1f0a70

## blocks-the-design: detached batches are silently lost

The PRD's child deletes the outbox file before calling `fetch` (`.pan/drafts/pan-6443.md:384-392`), ignores fetch rejections, and never checks HTTP status. The parent returns a synthetic 200 as soon as it spawns the child (`.pan/drafts/pan-6443.md:404-412`), so the SDK cannot apply its configured retries (`node_modules/posthog-node/dist/client.js:279-295`). A timeout, connection error, HTTP 500, or asynchronous spawn error therefore loses the batch permanently while appearing successful; a synchronous spawn failure also leaves its already-written outbox file behind. Keep the file until a verified 2xx response, define retry/replay for failed sends, and remove the file if the parent falls back to in-process fetch. Add failure-path tests alongside the success-only child test.

## blocks-the-design: outbox exposes the protected install identity

`AnalyticsService.capture` puts `getOrCreateInstallId()` in every event (`src/lib/telemetry/service.ts:84-99`). The telemetry contract protects that ID in a mode-0600 file (`docs/TELEMETRY.md:95-102`), and the implementation uses mode 0600 (`src/lib/telemetry/install-id.ts:125-129`). The proposed outbox writes the same SDK payload with `writeFileSync(file, data)` and `mkdirSync(dir, { recursive: true })`, without modes (`.pan/drafts/pan-6443.md:404-410`). With a normal 022 umask and a traversable `OVERDECK_HOME`, the batch file is 0644 and the new directory is 0755, exposing the protected ID and any opt-in operator hash to other local users. Create outbox files with mode 0600 and exclusive creation, and the directory with mode 0700; test the modes.

## footnote: integration timeout is shorter than specified

The PRD gives the real-child test `vi.waitFor(..., { timeout: 15_000 })` (`.pan/drafts/pan-6443.md:427-435`), but `vitest.config.ts:73` sets a 5,000 ms test timeout. Set that test's own timeout to at least 15 seconds if its wait is meant to run that long.
