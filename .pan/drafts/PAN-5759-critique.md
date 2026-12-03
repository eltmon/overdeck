plan-digest: 08acd93179a0879a869150681cfade1e4aeb96b4954ee74ee53b28285690b111

## blocks-the-design: Hashes can differ from served HTML

The PRD says the header hashes the HTML actually served (FR-3, `.pan/drafts/PAN-5759.md`, lines 52 and 87). But the server opens `index.html` for its response in `src/dashboard/server/server.ts`, lines 373–385 and 392–405, while the proposed Electron `onHeadersReceived` listener separately reads the path after response headers arrive (PRD lines 163–173 and 273–276). If an npx install replaces the file between those reads, the header has the new hashes and the response can contain the old inline scripts, so the desktop window blocks its own boot scripts. The proposed Playwright proof always hashes `response.text()` (PRD lines 201–206), which cannot expose this failure. Make the header and body come from the same immutable HTML version, or explicitly fail open when their identity cannot be guaranteed; add a test for a file replacement during a navigation.

## blocks-the-design: Blob exception permits main-window scripts

The checkpoint in `.pan/drafts/PAN-5759.md`, line 235, permits adding `blob:` to `script-src` if a blob worker needs to import code. `script-src` also governs `<script src="blob:...">` in the dashboard document; [CSP3's script-source rules](https://www.w3.org/TR/CSP3/) apply it to script requests, while `worker-src` separately governs worker creation. This fallback would let dynamically generated blob scripts run in the main window, weakening the stated script policy in FR-1 (PRD lines 48–50). Keep `blob:` out of the document's `script-src`. If that checkpoint fires, change the worker loading path or give the worker a separate, scoped policy, then prove the main document still rejects a blob script.

## sharpens-framing: Read failures have two logging rules

FR-5 requires one warning when the index read rejects (`.pan/drafts/PAN-5759.md`, line 63), but WI-2's rejection handler calls only `callback({})` (line 172), and its test requires only that callback (line 195). WI-4 converts the current production read rejection to `null` (lines 273–276), so that path logs today, but the listener contract and unit tests disagree with FR-5. Route both `null` and rejected reads through the same once-only warning and assert the warning in the rejection test.
