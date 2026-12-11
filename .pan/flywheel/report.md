# Flywheel report (2026-12-07)

Bound order book: `2026-12-06-browser-parity-epic-remainder-pan-6035` (Lane A, concurrency 3). All ten items merged, deployed and closed; the book is archived.

## Shipped this run (merged, deployed, closed)

Browser parity book (PAN-6035 epic remainder):
- PAN-6041, PAN-6045, PAN-6043, PAN-6049, PAN-6052, PAN-6047, PAN-6046, PAN-6051 (mobile app browser), PAN-6048 (Chrome extensions, #6296), PAN-6050 (desktop app native rendering, #6311).

Operator requests and substrate fixes:
- PAN-6202 (operator priority), PAN-6220 (mobile loading skeletons, TestFlight build 8), PAN-6223 (limits gauge clipping), PAN-6239 (Skills button), PAN-6264 (pause-all-notifications icon), PAN-6300 (Skills dialog rows no longer jump when toggled; off rows muted; #6305).
- PAN-6201, PAN-6212, PAN-6221 (cost backfill/reconciler/subagent cost capture), PAN-6270 (no-loss test timeout).
- PAN-6299 (#6312): the work agent's local gate now runs the repo-wide contract checks (telemetry docs, React Compiler skip baseline, slash-command manifest) a diff can break, before push. Filed after the same class sent five PRs back from CI and paused two agents.

Security audit PAN-6231 (fixes reviewed privately before merge):
- Dashboard: #6254 (dev UI loopback), #6292 (MCP sign-in approval needs the client's code), #6289 (isolated agent tokens: deny-by-default reads, live-token E2E gate), plus the 0.94.2 fixes.
- Services: #6306 (Connect closes a revoked device's idle socket on a timer) and #6308 (closes a socket whose device token was rotated). Merged; live only after the operator's `wrangler deploy`.

Releases: 0.94.0, 0.94.1, 0.94.2 (all three packages), 0.94.3 (core and contracts live; desktop staged). TestFlight builds 7, 8, 9.

## In flight

- PAN-6231 follow-ups owned by the audit conversation (conv-20261206-acf5): #6301-#6304, the audit-doc PR (opens when 0.94.3 is fully on npm), and the account-service consent fix (coding held for the operator's UX choice).

## Waiting on the operator

- Approve the staged `@overdeck/desktop` 0.94.3 on npmjs.com; then the Flywheel re-runs release run 47897716851.
- Deploy the Workers: `cd services/connect && npx wrangler deploy`; `cd services/account && npx wrangler d1 migrations apply overdeck-account --remote && npx wrangler deploy`.
- Choose the overdeck.ai loopback sign-in consent fix (confirm page recommended).
- Project-key rename `panopticon-cli` → `overdeck` (`pan project rename-key`) at a quiet window; tell conv-20261207-9583 when done.

## Substrate learnings this run

- A merge gate must branch on the parsed non-green count, never on the `gh` exit status (#6207 merged with pending checks).
- Repo-wide contract tests fail PRs the agent never ran locally; fixed structurally by PAN-6299.
- A one-off GitHub `startup_failure` (zero jobs, no workflow change) cannot be re-run; the next merge gives main its verdict.
- Stacked security PRs: after the base squash-merges, rebase the follow-up with `--onto origin/main <old base head>` before retargeting.

## Since the book closed (2026-12-07 evening to 2026-12-08 10:30 UTC)

Shipped (merged, deployed, closed): PAN-6304 (hide MCP tools isolated agents cannot call), PAN-6315 (planning/task-flow defects), PAN-6316 (Plan dialog false "Planning Active"), PAN-6320 (work agent start after planning: evidence-gated liveness, background retry, visible stall; supervised handoff, three private review rounds), PAN-6321 (Plan dialog clipped in the issue drawer), PAN-6328 (purple button contrast), PAN-6326 and PAN-6327 (issue view tabs and pickup redesign, started by another conversation). Security: #6289, #6306, #6308 merged; the audit write-up #6313 merged; 0.94.3 fully on npm. The project key was renamed `panopticon-cli` → `overdeck` (2026-12-08 04:34 UTC).

Stopped idle at 10:30 UTC: no released backlog (auto_pickup_backlog is off), nothing in flight.

Waiting on the operator: the overdeck.ai sign-in consent choice (#6314 is coded as the confirm page, held unmerged); the Connect and account Worker deploys (`wrangler deploy`, account migrations first).

## Since the last update (2026-12-09, through tick 683)

Shipped, deployed and closed:
- PAN-6352 (#6354): an account switch is detected, and the sessions still on the old Claude account are listed with a move action.
- PAN-6356 (#6368): a Needs-you card shows the passage of its tick message that names the item, and "show message" scrolls to it and highlights it.
- PAN-6359 (#6369): each stranded-session row links to its session.
- PAN-6360 (#6371, supervised handoff, TENET-10): a stranded session moves only when it is used: composer send, agent message, pipeline resume, or an "another account" refusal.
- PAN-6362 (#6374): the full-width account banner became an app-bar chip, with the list in a popover.
- PAN-6372 (#6373): the operator-interventions route tests failed on main every run, and the flaky-test list hid it. The test mock is fixed, and the file is out of quarantine.
- PAN-6231 closed after the audit agent's "Close it". The DoD overrides are recorded because its fixes shipped as separate PRs.
- PAN-3290: its empty leftover workspace was removed; the issue stays open and unstarted.

Learnings in state.md: a deploy restart that lands at the same moment as a planning→work handoff killed the PAN-6356 spawn; a plain `pan start` recovered it. A `pan tell` reply arrives in the other conversation's transcript, so read that transcript every tick while waiting.

Stopped idle: nothing in flight, nothing released, and auto-pickup is off.

After the stop, I ran three reloads for the Bots Together lead's merges: PAN-6363 and PAN-6364 (a6a8e90d0), PAN-6367 (033766b00) and PAN-6365 (e4a259d4b). PAN-6365 looked stuck to the lead, but it was in the merge train's normal 5-minute cooldown after its last CI check finished. Stopped idle again at tick 698.

## 2026-12-10/11 — wiki and viewer set, releases 0.95.0 and 0.96.0

- Shipped and deployed: PAN-6382 (PRD tab renders large docs), PAN-6386 (live output for backgrounded Bash), PAN-6389, PAN-6390, PAN-6387, PAN-6400, PAN-6388, PAN-6403, PAN-6405, PAN-6404 (the eight-issue wiki/viewer set, PRDs by a Fable 5.2 handoff), plus substrate fixes PAN-6414 (`pan show --health` no longer calls planning issues DEAD) and PAN-6419 (`pan done` refuses stale sync-sources/hooks bundles), and #6392 (currency test date time bomb).
- Released: v0.95.0 (core/contracts/desktop on npm after operator approval of staged versions; owned by conv-20261210-b037 after the first failure) and v0.96.0 (PAN-6404; desktop staged once, re-run once; clean install prints 0.96.0).
- Open: @overdeck/okf is not yet registered on npm; its first publish waits on the operator's npm token (conv-20261210-b037).
