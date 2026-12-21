# PAN-6928 evidence summary

**Date:** 2026-12-21 (UTC). **Main:** `d9c9dfc2f46`. **Branch:** `feature/pan-6928`.
**Build:** `overdeck-account` `1fc70676-7c2e-4b50-9997-bf63a4831654` (14:06:14Z), `overdeck-connect` `7bd89e8b-1f60-42ec-8942-c43e1d09eae8` (14:06:40Z).
**Atlassian app:** `Overdeck`, app id `8a77c397-316f-49fe-a3ae-cb2a36c911fa`, resource-level, sharing off.
**Review status:** the developer console offers no review for an OAuth 2.0 (3LO) app (`review.md`).

## Read this first

- **The live check was not run.** The operator chose to release without testing (decision `od-565911e2`: "don't test it just release it"). The D-3 probe, the test machines, the test-site connect, the external-account check and the renewal and revoke checks were cancelled. PRD 6924 D-3 is still open.
- **Jira sign-in is deployed but paused.** Plan "Deploy now, Jira on later" (decision `od-4df81fba`): `JIRA_INSTALLS_PAUSED` is set, `/healthz` reports `jira: false` and the install link shows the paused page.
- **Sharing is blocked** on a privacy policy and terms page ([eltmon/overdeck-landing#18](https://github.com/eltmon/overdeck-landing/issues/18)) and on Atlassian's personal-data reporting duty ([PAN-6978](https://github.com/eltmon/overdeck/issues/6978)).
- **The agent ran the deploy**, on the operator's instruction (decision `od-2dab9e8a`), including both pending account migrations `0013_orgs` and `0014_connect_codes`.
- **No changelog entry** and no announcement: PRD D-15 requires every FR-5 and FR-6 row to pass, and none ran.
- **To turn Jira on:** enable sharing in the console, then `npx wrangler secret delete JIRA_INSTALLS_PAUSED` in `services/connect`, then `node scripts/anywhere/jira-live-check.mjs health` must print three `ok` lines.

## Issue checkboxes

| Checkbox | Status | Evidence | UTC |
| --- | --- | --- | --- |
| One Atlassian account connects two sites: each consent returns exactly one site | pending: cancelled by the operator | none | |
| The same site is connected from two machines | pending: cancelled by the operator | none | |
| Every grant refreshes twice, and no refresh breaks another grant | pending: cancelled by the operator | none | |
| Sign-in links are not tied to the browser that started them | passed: decided and shipped by PAN-6957; the owner check is deployed and `/auth/connect-install` answers 400. Not exercised with a second account. | `health.txt` | 14:06 |
| Production app registered (resource-level, scopes, callback) | passed | `production-app.md` | 13:50 |
| `JIRA_CLIENT_ID` and `JIRA_CLIENT_SECRET` set through `request_secret` | passed | `secrets.md` | 14:03 |
| Worker deployed; `/healthz` reports `jira: true` | partly: both Workers deployed; `jira: false` because sign-in is paused by the operator's plan | `health.txt` | 14:06 |
| Sharing enabled, and a free outside account connects | pending: sharing blocked (overdeck-landing#18, PAN-6978); check cancelled | `production-app.md` | |
| Two people on one site and one on a second site: read, create, comment, transition, link | pending: cancelled by the operator | none | |
| Renewal, revoke, reconnect and disconnect checked | pending: cancelled by the operator | none | |
| Submitted for Atlassian review; warning described | partly: no review exists for this app type (recorded); no warning observed, because no outside account connected | `review.md` | 14:10 |
| Changelog entry added | pending: D-15 forbids it until FR-5 and FR-6 pass | none | |

## Requirements

| Requirement | Status | Evidence |
| --- | --- | --- |
| FR-1 D-3 settled with a dev app | pending (cancelled) | none |
| FR-2 production app registered | passed | `production-app.md` |
| FR-3 Jira secrets set from `request_secret` | passed | `secrets.md` |
| FR-4 deployed, Linear live, owner check served | passed with sign-in paused: owner check 400, Linear healthz and refusals ok, hosted smoke exit 0; `jira: false` by plan | `health.txt` |
| FR-5 outside account connects and uses Jira | pending (cancelled; sharing blocked) | none |
| FR-6 renewal, revoke, reconnect, disconnect | pending (cancelled) | none |
| FR-7 review submitted, warning in user docs | partly: no review route exists; docs state that and the requested access | `review.md`, `configuration/issue-trackers.mdx` |
| FR-8 check tool | passed: four named tests pass | `tests/unit/scripts/jira-live-check.test.ts` |
| FR-9 docs and changelog match what was proven | passed: runbook, checklist and user docs updated; no changelog by D-15 | `docs/JIRA-SIGN-IN-LIVE-CHECK.md`, `docs/CONNECT-SERVICE.md` |
| NFR-1 no secret in output or evidence | passed: `scan .pan/uat/pan-6928` exits 0 | this directory |
| NFR-2 main dashboard Jira state untouched | passed: hashes equal (below) | `preflight.md` |
| NFR-3 fixed request counts, no retries | passed: tested | `tests/unit/scripts/jira-live-check.test.ts` |
| NFR-4 evidence names no person | passed | this directory |

## Main dashboard Jira state (NFR-2)

| Item | Before (preflight) | After (2026-12-21T14:19:32Z) |
| --- | --- | --- |
| `~/.overdeck/integrations/jira-sites.json` | absent | absent |
| `tracker_keys` of `~/.overdeck/config.yaml` | `9fdb594c469eacdf8a49fa5756a6fdb5e7cd5632cf7a7f77df1f0e5777a483f5` | `9fdb594c469eacdf8a49fa5756a6fdb5e7cd5632cf7a7f77df1f0e5777a483f5` |

## Issues filed

- [eltmon/overdeck-landing#18](https://github.com/eltmon/overdeck-landing/issues/18): publish a privacy policy page (and a terms page) on overdeck.ai.
- [PAN-6978](https://github.com/eltmon/overdeck/issues/6978): report stored Atlassian account data through Atlassian's Personal Data Reporting API.
- [PAN-6987](https://github.com/eltmon/overdeck/issues/6987): `pan task done` accepts an `Item:` trailer from another issue's commit on main (found while closing `docs`).

## Cleanup

No test machines, test sites, dev app or grant files were created, so there is nothing to remove. Ports 3421 and 3422 have no listener. The production app and the Worker secrets stay.
