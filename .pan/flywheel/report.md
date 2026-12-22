# Flywheel report — 2026-12-22 ~10:55 UTC (first run on Opus 5.6)

## Shipped this run
- **Release 0.99.0** complete: five npm packages, GitHub Release with 11 assets, clean install checked.
- **Security book (second pass), 12 of 12 closed:** PAN-6255, 6256, 6257, 6258, 6282 (already fixed by #6289), 6283, 6284, 6285, 6286, 6287, 6288, 7018. All deployed.
- **Follow-up security fix:** PAN-7023 (isolated agents can no longer read other conversations' transcripts or `~/.overdeck.env`). Deployed.
- **Product:** PAN-7020 (show what an agent is waiting on), PAN-7028 (OpenCode 2.x conversations start again). Deployed.
- **Tests:** PAN-7016 and PAN-7031 (flaky browser specs). PAN-7031 is merged; it changes tests and docs only.

## Substrate fixes this run
- PAN-7008: the Deacon's orphan reaper killed healthy Playwright test dashboards every 10 minutes. Earlier reports blamed CPU load.
- PAN-7044: "database is locked" 500s came from transactions that read before they write and begin deferred. The write lock is now taken first.
- PAN-7024: local Playwright runs now wait in the shared gate queue (at most 4 workers, 10 minutes).
- PAN-7036: `pan reload --green` deploys the newest commit whose CI passed.
- PAN-7018: the plan critic starts reliably on a loaded host.

## In flight
- PAN-6979 (one ticket across many repos): built and pushed (w1 to w7). Waiting for the operator to name three repos or a ticket for the live merge check, or to skip it.

## Next
- Draft book `2026-12-22-faster-ci-tests-and-dashboard` (PAN-6112, 6111, 6115, 6116, 6114, 6128, 4544, 5972), waiting for the operator to start or change it. Nothing else is pickable: automatic backlog pickup is off.

## Parked / held
- PAN-6396 (needs design), PAN-6949 (xBRIEF viewer: design approved, not in a book, waiting for the operator to start it), PAN-6698 (epic), PAN-4886 and PAN-5058 (`.pan/parked.md`).
- Small, not started: PAN-7030 (one CodeRabbit note on PAN-6283).
