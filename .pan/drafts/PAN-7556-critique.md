plan-digest: a2ae5337052a5a78a96feba7def1b036fba29dae5344f8a0b3da84227c8fbffd

## blocks-the-design: a setup step is not proof of a network failure

The proposed marker runs on `failure() && env.SETUP_FAULT == ''` after *any* checkout or setup action failure (PRD lines 119–142). Only the repository's install, pack, unpack and checksum scripts set `SETUP_FAULT`; `actions/checkout` and `oven-sh/setup-bun` cannot distinguish a bad ref, missing `.bun-version`, permission error or invalid action input from a network error. The relay then treats the marker's successful step as proof and reruns the job (PRD lines 168–182), potentially telling the agent that its code is not at fault. Add a network-specific signal for every setup step eligible for automatic rerun, or leave unclassified action failures on the existing feedback path. Test a deterministic nonnetwork checkout/setup-action failure as well as the network case.

## blocks-the-design: network setup still runs after the marker

PRD lines 130–136 explicitly leave `pip install` behind the marker in `integrations`. The current job downloads the Hermes plugin at `.github/workflows/ci.yml`, line 860; `test-browser` also installs tmux through apt at line 684, and `mobile-android` fetches Robolectric at lines 741–746. If these downloads exhaust their own retries because of the network, the marker is already past, so the red job still wakes the agent and violates FR-4/FR-5 (PRD lines 47–49). Include these download steps in the setup boundary and classify their exhausted failures, or explicitly narrow FR-4/FR-5 and the issue's promised coverage.

## blocks-the-design: a Bun-only change skips affected workflows

WI-2 adds `.bun-version` only to `ci.yml`'s `mobile` and `install` path filters (PRD lines 104–108). The three separate pull-request workflows that run `setup-bun` have path filters without `.bun-version`: `.github/workflows/computer-use-macos.yml`, lines 17–23; `.github/workflows/computer-use-windows.yml`, lines 29–33; and `.github/workflows/desktop-build.yml`, lines 18–23. A PR that changes only the Bun pin will not run their macOS, Windows or desktop builds, even though all three will use the new pin later. Add `.bun-version` to those pull-request triggers and test a version-only change against the workflow path filters.

## blocks-the-design: an old attempt can request another rerun

D-8 relies solely on the failed job's `run_attempt` and stores no rerun decision (PRD line 72). WI-5 retries `rerun-failed-jobs` POSTs without reading run state between tries (lines 181–183). A duplicate `check_suite` delivery, or a lost response to an accepted POST, can read the same attempt-1 job and issue another POST; a refusal then wakes the agent while the first rerun is underway. The existing `red-main` repair re-reads current run state before POST (`src/dashboard/server/services/red-main.ts`, lines 549–563). Apply that check before each PR rerun request and after an ambiguous failure, with a test for duplicate suite events and accepted-POST/lost-response behavior.
