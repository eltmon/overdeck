plan-digest: 68a435da86c0f9495fa2baf74f4d534cc13e2c77de2e10dab3a2d688b64c820f

## blocks-the-design: Failed process lookup leaves work running

FR-5 in `.pan/drafts/pan-7024.md`, line 56, promises that no process survives when the slot is released. WI-2's `killLeftovers` returns without killing anything when `snapshot()` fails (lines 290–293), then `forceStop` releases the slot and exits only the runner (lines 301–305). The existing `readProcessTreeSnapshot` returns `null` when `ps` fails or times out (`src/lib/agents/runtime-pid-probe.ts`, lines 99–123), so this is a reachable path. A dashboard child can continue using CPU after the queue admits another gate. The proposed failure test (PRD line 352) checks release and exit but omits child liveness. Add a cleanup fallback that can identify and kill the run's children when `ps` fails, and make the failure test prove they are gone before release. If that guarantee cannot be made, narrow FR-5 and the slot-release behavior to the actual guarantee.

## blocks-the-design: Command lines do not identify reused PIDs

WI-2 says matching the command line means a reused PID is never killed (`.pan/drafts/pan-7024.md`, lines 260–269). But `ProcessTreeSnapshot` stores only PID, parent PID, command name and arguments (`src/lib/agents/runtime-pid-probe.ts`, lines 49–53 and 78–97). A new, unrelated process can reuse an exited child's PID and the same command line; `leftoverPids` then selects it and `process.kill(pid, 'SIGKILL')` kills it (PRD lines 267–269 and 280–295). The proposed test only covers a reused PID with *different* arguments (PRD line 355). Record and compare a process start identity, such as `/proc/<pid>/stat` start time, before killing an orphaned PID; add a same-arguments PID-reuse test.
