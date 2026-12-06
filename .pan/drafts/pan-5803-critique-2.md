plan-digest: ab5fb014ac69d4385bec4f6a606fcfa8c3134a4a72ee8fdae402eb29f4af04a1

## blocks-the-design: Shutdown still offers non-work agents

The plan says only `role: 'work'` agents are offered for every cause (PRD lines 18, 45; xBRIEF `service-herdr-agents`), but its shutdown work leaves the existing path intact. `src/lib/shutdown/drain-record.ts:41-42` accepts every `kind === 'agent'`; `src/dashboard/server/services/shutdown/end.ts:36-37` passes all of them to `seedShutdownOffer`; and `src/dashboard/server/services/backend-restart-recovery.ts:243-245` adds each agent without checking role. A shutdown that stops a review or test agent will still put it in the dialog and allow manual resume, violating the stated non-goal. Filter shutdown agents by the persisted state role (or record role during drain and filter it at `resumeOfferSessions`), and add a shutdown test with both work and non-work agents.

## blocks-the-design: An in-flight heartbeat can erase the clean stamp

PRD lines 42 and 123 specify an async heartbeat that reads the marker, then writes by temp-file rename; `stampDashboardRunCleanExit` clears the interval, re-reads the marker, and writes a clean stamp. Clearing an interval does not wait for a tick already running. If that tick reads `cleanExitAt: null`, the signal handler can write `cleanExitAt: now`, and the tick can rename its older null value afterward. The next `pan reload` boot then classifies a clean exit as `no-clean-exit` and raises a false recovery offer. Serialize marker updates and make the clean stamp await any in-flight heartbeat before its final ownership check and write; test this exact interleaving with deferred reads or writes.

## sharpens-framing: The scan exceeds its eight-read limit

PRD line 51 promises at most eight concurrent file reads during the boot scan, but WI-3 line 150 uses `listAgentStatesAsync`. That function maps every agent directory to `readFile` inside one `Promise.all` (`src/lib/agents/agent-state-read.ts:383-400`), so its state-file phase is unbounded; the PRD itself counts 2,676 agent directories at line 30. The proposed eight-way limit applies only to later activity reads. Bound the state-file phase too, or narrow the stated limit to activity reads and state the expected boot I/O cost.

## sharpens-framing: The pressure line claims admission from memory alone

PRD lines 50 and 267 calculate the dialog's `ok` band solely from `MemAvailable`, then label it “pressure low · admitting.” The actual resume wait calls `assessMemoryPressure` (`src/dashboard/server/services/backend-restart-recovery.ts:359-374`), whose verdict also reads CPU load and PSI and applies hysteresis (`src/lib/cloister/memory-governor.ts:293-319`). The dialog can say “admitting” while Resume all waits for CPU or PSI. Label the snapshot as a memory-only reading, or derive a read-only display verdict that reflects all admission inputs without advancing governor state.
