# PAN-6150 E-AC-2: offline target (WI-11)

| Half | Status | Evidence |
| --- | --- | --- |
| Queued notice within 10 s while the target is offline | **passed** | 1057 ms |
| Work starts when the target reconnects (bound 5 min here, 24 h in E-AC-2) | **passed** | 1216 ms after the test server listened again |

Deviation: Linear numbered this issue `LLC-6` (the plan's `LLC-4`).

- The test machine was stopped by killing the process listening on port 3411 (`node ~/.overdeck-linear-check/server.js`) at `2026-12-14T15:58:37.260Z`; afterwards nothing listened on 3411.
- `LLC-6` "Offline check" (`828bc81a-c983-47be-9f59-37c0f4751b8b`), created and delegated by the installer at `15:58:58.904Z`.
- Session `bdcc38f0-441b-4c95-8061-94b5e21d5a88`, created `15:58:59.010Z`:

| Activity | Type | createdAt | Text |
| --- | --- | --- | --- |
| `c0d85f61-7f65-4ea4-be94-cfc938319df8` | prompt | 15:58:59.010Z | (the delegation) |
| `34590624-7393-4c78-aece-921ca7d6a974` | thought | 15:59:00.067Z | "Queued: `<machine>` is offline. Work starts when it reconnects (within 24 hours)." |
| `44e23406-b119-4b97-b6e9-13fdfdbc7656` | thought | 15:59:25.592Z | "Starting LLC-6 in Linear live check." |

- `timeline` reports `first-activity-ms 1057` (bound 10000 ms).
- The test server was started again (from the test repository) and answered `/api/environment` at `15:59:24.376Z`. The held event was delivered and the start posted 1216 ms later. `lc pan status` then listed `planning-llc-6`, Issue `LLC-6`, Status `running`.
