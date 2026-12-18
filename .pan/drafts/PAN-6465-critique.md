plan-digest: d12b04c6c0de72a51f8c807f8956fa32ece7bfd9bbb258a4a601ef9bfe3b8de9

## sharpens-framing: Dashboard restart route is omitted

The PRD says there is no HTTP route inside the dashboard that stops it and identifies the issue's route as the supervisor route. The dashboard does expose `POST /api/system/restart-dashboard` at [meta.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-6465/src/dashboard/server/routes/misc/meta.ts), lines 411–420. Its handler calls `restartDashboardDetached`, which spawns `pan restart --dashboard` at [dashboard-restart.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-6465/src/dashboard/server/services/dashboard-restart.ts), lines 8–12 and 50–60. This path does reach `stopDashboardBody`, so the implementation boundary can stay. Correct the PRD's route claim and sender inventory to include both the dashboard route and the supervisor route.

## sharpens-framing: Dev reload bypasses the stop intent

The PRD says `pan reload` reaches `stopDashboardBody` and writes an operator intent. When `pan dev` owns the dashboard, `pan reload` instead sends SIGUSR2 to the dev supervisor at [reload.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-6465/src/cli/commands/reload.ts), lines 290–322; the supervisor then sends SIGTERM directly to the dashboard child at [dev.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-6465/src/cli/commands/dev.ts), lines 488–503. No proposed intent write covers this path, so the child stamps `signal` for a deliberate reload. If that reload leaves no replacement marker and the host later reboots after 10 minutes, the classifier can make a spurious offer. Add an intent write immediately before the dev supervisor's deliberate child SIGTERM, with a test for that branch, or explicitly scope the requirement and docs to detached-dashboard reloads.

## sharpens-framing: Document the two signal windows separately

WI-5 says a `signal` stamp at any reboot gap has an activity window ending 90 seconds after the stamp. WI-4 explicitly preserves the existing short-gap branch: [run-marker.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-6465/src/dashboard/server/services/restart-recovery/run-marker.ts), lines 174–181, returns `windowEndMs: hostBootMs` when the gap is at most 10 minutes. The new 90-second end applies only after a longer gap. Change WI-5's `host-rebooted` bullet to state both window rules.
