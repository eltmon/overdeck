plan-digest: 971b0617dccf84e4f2cf519e63fcf6c81b37ac3b6b6d0ab10dd27fcde96a4080

## sharpens-framing: No-scan requirements lack a direct assertion

The PRD requires zero peer-rule reads when isolation is off (FR-1, line 145) or a route is free (FR-2, line 147), but AC-1 and AC-2 (lines 476–481) assert only HTTP status and pure route matching. A health request could still run the expensive scan and satisfy those criteria, leaving the reported hang. The existing scan starts with `fs.readdir(fs.rootsDir())` in `src/lib/agent-isolation/roots.ts:53`, and the exported `realProcFs` at line 27 gives the integration test an instrumentation point. Add a request-level assertion that a registered root causes zero roots-directory reads for `GET /api/health` and for a session mint with the switch off, then assert a new session mint with the switch on does read it. Restore the instrumented method after the test.

## sharpens-framing: Keep-alive test does not prove socket reuse

WI-2 (PRD lines 269–276) asks for one `http.Agent({ keepAlive: true, maxSockets: 1 })` and expects health 200 followed by mint 401. An agent may open a replacement socket if the first closes; those statuses would still pass even if the health request had cached a negative verdict on its socket. The current helper explicitly creates a new connection with `agent: false` (`src/dashboard/server/__tests__/isolated-peer.test.ts:142–150`), so simply supplying an agent is insufficient evidence. Capture the first request's client socket or local port and assert the mint reuses it (or assert `req.reusedSocket` on the mint) before accepting the 401 result.
