# Flywheel report — 2026-12-23 ~12:10 UTC

The operator asked on 2026-12-23 02:13 UTC for the recent new issues, and for plan files to open in the xBRIEF viewer. All of it that runs on the operator's machine is live there (build 6ed0a3a1a, `main` green). That commit is the release candidate.

## Waiting for the operator
- **Release 0.100.0:** needs a "go". `npx @overdeck/xbrief` also needs one npm sign-in for its first publish (docs/RELEASING.md). The operator's work computer keeps 0.99.0 until then.
- **overdeck.ai connect service:** needs a yes to deploy PAN-6972 (second integration sign-in) and PAN-6978 (no Jira names or account ids stored). Both are merged; neither is active on Cloudflare yet (docs/CONNECT-SERVICE.md).
- **PAN-6979** (one ticket across many repos): built. The live check needs three repos, a ticket whose PRs it may merge, or "skip the live check".
- **After the release, on a Mac:** reboot, then check that Herdr starts, the resume offer appears, `pan restart --full` ends, and `pan` works in a new terminal (PAN-7052, 7053, 7054, 7056).

## Live
- **Plans:** xBRIEF viewer and editor (PAN-6949), plan files open in it (PAN-7058; checked on the live dashboard).
- **After a reboot:** Herdr restarts, dead conversations end, `pan restart --full` finishes (PAN-7052, 7053, 7054); `pan` on the shell PATH (PAN-7056).
- **Memory:** warning, record and host-wide history (PAN-7055; samples checked live).
- **Approvals:** long waits are visible, late ones need a second confirmation, and a delivered message can no longer answer a prompt (PAN-7057).
- **Browser:** control returns after a disconnect (PAN-6951), paused input explains itself (PAN-6952).
- **Dashboard:** project home fits every width (PAN-6977), side panels (PAN-7073), Changes panel (PAN-6993), backlog page (PAN-7002), Settings autosave (PAN-7012).
- **CLI, planning and integrations:** PAN-6948, 6955, 6961, 6965, 6987, 6989, 6991, 7001, 7003, 7005, 7051; the local part of PAN-6978.
- **Security:** PAN-7048, 7030.
- **Tests:** PAN-6959, 7049.

## Substrate fixes this run
- PAN-7059: starts were refused right after their own stack rebuild, because the check read an old container list.
- PAN-7089: every CI and release install retries. One npm 403 had turned `main` red.
- Review caught a test that started real dashboard units on the host (PAN-7052) and a tmux path that could approve a prompt (PAN-7057).

## In flight
- PAN-7105 (flaky frontend test that turned `main` red once): PR #7106. Tests only.

## Next, after the Claude usage reset (2026-12-24 19:00 UTC; weekly usage is 92%)
- First: PAN-7076 (macOS counts app memory as available, so the low-memory warning comes late there).
- Then: PAN-7074, 7088, 7060, 7061, 7070, 7075, 7097, 7098, 7099.
- PAN-7102 (let active order books start work by themselves) waits for the operator's decision.
- PAN-3554 (red `main` has no owner): evidence added that automatic merging ignores a red `main`.

## Parked / held
- PAN-6396 and PAN-6953 (need design), PAN-6698 and PAN-6976 (epics), PAN-4886 and PAN-5058 (`.pan/parked.md`).
- Draft book `2026-12-22-faster-ci-tests-and-dashboard`: waits for the operator to start or change it.
