# Linear agent live check (E-AC-1 to E-AC-8)

How to run the Linear agent's acceptance criteria ([PAN-6140](https://github.com/eltmon/overdeck/issues/6140), epic [PAN-6139](https://github.com/eltmon/overdeck/issues/6139)) against the real Linear and the deployed connect Worker, and what the first run found ([PAN-6150](https://github.com/eltmon/overdeck/issues/6150), 2026-12-14 and 2026-12-15, branch `feature/pan-6150`). Each section gives the commands, the expected output, the cleanup and that run's status. The evidence files are in `.pan/uat/pan-6150/` on that branch; `.pan/uat/pan-6150/README.md` is the summary table.

Omit personal names, secrets and message bodies from evidence. Before every evidence commit, run `node scripts/anywhere/linear-live-check.mjs scan .pan/uat/pan-6150`; it must exit 0.

## The check tool

`scripts/anywhere/linear-live-check.mjs` (pure logic in `linear-live-check-lib.mjs`, tests in `tests/unit/scripts/linear-live-check.test.ts`) reads secrets only from files. Each line it prints is `ok   <step>` or `FAILED <step>: <detail>`; it exits 0 or 1.

| Command | What it checks |
| --- | --- |
| `health [--connect <url>] [--webhook-secret-file <path>]` | `/healthz` has `linear: true`; `/i/linear/install` answers 400 (not 503); a bad `Linear-Signature` and a correctly signed but 61 s old webhook both answer 401. Four requests (three without the secret), no retry. |
| `timeline <sessionId> --key-file <path>` | A session's activity ids, types and timestamps, and `first-activity-ms`: the delay from the session's `createdAt` to the first activity that is not the user's own prompt. |
| `probe <identifier> --key-file <path>` | IC-1 (`issue(id:) { delegate }`) and IC-2 (`issueRepositorySuggestions` with `[CandidateRepository!]!`), once each. |
| `scan <file-or-dir>...` | Fails on `lin_oauth_`, `lin_api_`, `Bearer `, `"accessToken"`, `"refreshToken"`, `"agentActivity"`, `"previousComments"`, `"promptContext"`, `client_secret` or `-----BEGIN`; prints line numbers only. |

## Prerequisites

- `cd services/connect && npx wrangler whoami` succeeds. The four Linear Worker secrets are set (`docs/CONNECT-SERVICE.md`, "Deploy", step 6), and `node scripts/anywhere/linear-live-check.mjs health --webhook-secret-file <file>` exits 0. Agents set those secrets; a Worker deploy stays operator-only.
- `glab auth status` succeeds (the test project lives on GitLab).
- Overdeck's Linear app exists in a Linear workspace you can use for tests (`.pan/uat/pan-6150/linear-app.md` lists its settings). The first run used a new workspace `Overdeck` with teams `LLC` and `UNM`. Linear's free plan allows two teams and invites admins only.
- A test machine: a second dashboard on the same host, built from the branch under test, with its own home (`.pan/uat/pan-6150/test-machine.md`):
  - home `~/.overdeck-linear-check` reached as `OVERDECK_HOME=/tmp/odk-lc`, port 3411, its own tmux socket `overdeck-lc`;
  - a wrapper `~/.overdeck-linear-check/lc` that unsets the agent token variables, sets those values and puts a `pan` shim for the branch CLI first on `PATH` (the installed `pan` may lack new verbs);
  - started **from the test project's directory**, not from an Overdeck worktree: the backlog sequencer uses the server's working directory as its project root ([#6571](https://github.com/eltmon/overdeck/issues/6571));
  - `config.yaml` = the main config with `integrations.linear.delegation: true`, `user_access: [glab]`, no `tracker_keys`, and `traefik.enabled: false`. The home takes only your sign-in of `glab`; its test keys go into its own `<home>/.overdeck.env` (mode 0600), here `~/.overdeck-linear-check/.overdeck.env` ([A second dashboard with its own home](CONFIGURATION.md#a-second-dashboard-with-its-own-home));
  - `projects.yaml` with only the test project (`tracker: linear`, `issue_prefix` and `issue_prefixes` set to the team key, a private GitLab `gitlab_repo`, `quality_gates` that run `true`). Set `issue_prefix` too: pipeline membership ignores `issue_prefixes` ([#6572](https://github.com/eltmon/overdeck/issues/6572));
  - signed in with `lc pan account login`; restart the test server after the sign-in so it joins the directory ([#6573](https://github.com/eltmon/overdeck/issues/6573)).
- A second Linear user in the test workspace who stays off the allowlist (E-AC-6 and the member check). The first run used a Gmail plus alias; the operator passed Linear's human check and entered the emailed code.
- The test workspace's personal API key in a 0600 file, for `timeline` and `probe`, and later as `LINEAR_API_KEY` in the test machine's `<home>/.overdeck.env` (IC-4).
- Secrets move from Linear's copy buttons through the desktop clipboard into a 0600 file or `wrangler secret put` on stdin, never printed (`xclip -selection clipboard -o | npx wrangler secret put <NAME>`), or from `request_secret` files.

## D-6140-20 | Install, member access and revocation

1. `lc pan integrations install --json`, open the link, approve both Linear screens (identify, then the app-actor scopes). `lc pan integrations list --json` shows the install `active` with the test machine's environment id.
2. Two minutes later the install is still listed: revoking the identify-step token does not uninstall.
3. `lc pan integrations allow "<second user's exact name>"` and `disallow` both exit 0; the members route answers.
4. Linear → Settings → Applications → Overdeck → Revoke access. Within 2 minutes `lc pan integrations list` shows no install. Install again; keep this installation active until E-AC-8 finishes.

**Status (2026-12-14): passed.** Still listed after 2 min 4 s; gone 64 s after the revoke; reinstalled `15:30:34.913Z`. The member list includes Linear's app users ([#6574](https://github.com/eltmon/overdeck/issues/6574)). [Evidence](../.pan/uat/pan-6150/install.md).

## E-AC-1: delegation starts the agent; first activity within 10 s

Create an issue in the mapped team and delegate it to Overdeck. Run `timeline <session> --key-file <key>` and `lc pan status`. Expect a running agent and a first activity within 10 seconds. Keep the agent running for E-AC-3 and E-AC-4.

**Status: passed.** First agent activity 1033 ms (start failed for want of a key, IC-4) and 897 ms (started); `planning-llc-1` ran. [Evidence](../.pan/uat/pan-6150/e-ac-1.md).

## E-AC-2: offline target queues, then starts on reconnect

Stop the test machine by the pid that listens on 3411. Delegate an issue; the session shows "Queued: `<label>` is offline. Work starts when it reconnects (within 24 hours)." Start the test machine again; the session shows "Starting `<ID>` in `<project>`."

Confirm the start with `lc pan status`, then stop the test issue with `lc pan kill <identifier>`. Leave the server running.

**Status: passed.** Queued after 1057 ms; started 1216 ms after the test server listened again. [Evidence](../.pan/uat/pan-6150/e-ac-2.md).

## E-AC-3: a question becomes an elicitation; a Linear reply answers it

With the issue's agent running, `lc pan tell agent-<id> "… ask the operator with pan ask which word …: alpha or beta …"`. Pick an option in Linear's session panel (chip, then **Continue**). The session shows "Sent your answer to the agent working on `<ID>`.", and the agent continues. Keep the merge request open for E-AC-4.

**Status: passed.** Elicitation 14 s after the tell; "Sent your answer…" 3115 ms after the pick; `beta` pushed and merged. [Evidence](../.pan/uat/pan-6150/e-ac-3-4.md).

## E-AC-4: the merge request link shows; merge posts a final response

When the pipeline opens the merge request, the session shows "`<ID>` is in review: [!n](…)" and a "Merge request !n" link. Merge it (`glab mr merge <n> --yes` in the test repository). The session shows "Merged [!n](…). `<ID>` is done."

Use `timeline <session> --key-file <key>` to record the response ID. The merge completes this test issue.

**Status: passed.** The final response came 448 s after the merge. [Evidence](../.pan/uat/pan-6150/e-ac-3-4.md).

## E-AC-5: stop from Linear

With an agent running, press **Stop agent** in Linear's session panel. The session shows "Stopped `<ID>`. The workspace and branch are kept." and `lc pan status` shows the agent `stopped`. Keep the branch and workspace.

**Status: passed** (2022 ms). [Evidence](../.pan/uat/pan-6150/e-ac-5-6.md).

## E-AC-6: a non-allowlisted user is refused

Signed in to Linear as the second user, delegate an issue. The session gets one response: "Only people on this workspace's Overdeck allowlist can use Overdeck here. Ask `<installer>` to add you in Overdeck Settings → Anywhere → Integrations." Confirm with `lc pan status` that no agent started. Check that no workspace exists for this issue. Leave the second user off the allowlist.

**Status: passed** (726 ms). [Evidence](../.pan/uat/pan-6150/e-ac-5-6.md).

## E-AC-7: signature refusals and logs

Run `npx wrangler tail overdeck-connect --format json > <scratch>/tail.json` in the background (in `services/connect`). Run `health --webhook-secret-file <file>`, delegate an issue, reply once in its session, stop it. Stop the tail and run `scan <scratch>/tail.json`; it must exit 0. Commit only a summary, never the tail.

**Status: passed.** Bad signature and stale webhooks answer 401; each webhook logs one line with `frame` and `outcome` only; scan of the 20 events finds nothing. [Evidence](../.pan/uat/pan-6150/e-ac-7.txt).

## E-AC-8: a token after the first one expires

At least 24 h 10 min after the reinstall, mention Overdeck again on the never-delegated issue. The session shows "Looking into your comment on `<ID>` in `<project>`.", which needs a token the Worker refreshed. `git grep -n "api.linear.app/oauth" -- src` finds nothing: machines never refresh. Encryption at rest is proven by `tests/integration/services/connect/miniflare-linear.test.ts` (AC-6140-4).

Run `node scripts/anywhere/linear-live-check.mjs timeline <session> --key-file <key>` and compare the machine thought's timestamp with `installedAt` from `lc pan integrations list --json`. Verify the text in Linear. The first thought only acknowledges delivery. Keep the installation for the next run.

**Passed.** On 2026-12-15 at 15:41:03.821 UTC the machine posted the expected thought on `LLC-2`, 24 h 10 min 28.908 s after reinstall. [Evidence](../.pan/uat/pan-6150/e-ac-8.md).

## Mention (FR-2)

Comment `@overdeck <question>` on an issue that is not delegated. The session shows "Looking into your comment on `<ID>` in `<project>`." and then the conversation's answer as a response. Confirm with `lc pan status` that no issue agent started. Keep this issue undelegated for E-AC-8.

**Status: passed** (answer after 11.1 s). [Evidence](../.pan/uat/pan-6150/mention.md).

## IC-1 | Look up the delegate by identifier

Run `node scripts/anywhere/linear-live-check.mjs probe <identifier> --key-file <key>` on the delegated issue and the mention target. Expect `delegateNull false` and `delegateNull true`, respectively. The probe only reads the issue.

**Passed.** Linear returned a delegate for [the delegated issue](../.pan/uat/pan-6150/e-ac-1.md) and none for [the mention target](../.pan/uat/pan-6150/e-ac-8.md).

## IC-2 | Check repository suggestions

Use the same probe on the delegated issue. Expect `ok   ic2-repository-suggestions` and a count. Delegate an issue from an unmapped team and check the project choices. Keep the question open for IC-3. Since [#7850](https://github.com/eltmon/overdeck/issues/7850) this part needs a computer where the dashboard of `~/.overdeck` is not in use: beside it, a test machine leaves an issue that none of its projects owns alone, and asks nothing.

**Passed.** Linear accepted `[CandidateRepository!]!` and rejected the old type. It returned no suggestions, so Overdeck used key order. Only one project qualified. [Evidence](../.pan/uat/pan-6150/ic-2-3.md).

## IC-3 | Choose a project

Pick the project in Linear and press **Continue with selected option**. Expect a "Starting" thought and a running agent in `lc pan status`. Run `lc pan kill <identifier>` on this test issue and remove the temporary team mapping from the test project's `issue_prefixes`.

**Passed.** Linear sent the option value in `content.body` with no signal. The existing decoder started work 857 ms after the pick. The fixture test `prompted select pick decodes as the observed Linear payload` covers this case. [Evidence](../.pan/uat/pan-6150/ic-2-3.md).

## IC-4 | Check which key reads the issue

Before E-AC-1, try a delegation without a personal key for the test workspace. Check `lc pan status` and the start log. Put `LINEAR_API_KEY=<key>` into the test machine's `<home>/.overdeck.env`, restart the test machine, and mention Overdeck on the still-delegated issue. Keep this key on the test machine for the remaining checks.

**Passed.** The first start failed with "Entity not found: Issue". After the key changed, the planning agent started. The target machine needs a key for the delegating workspace ([#6569](https://github.com/eltmon/overdeck/issues/6569)). [Evidence](../.pan/uat/pan-6150/e-ac-1.md).

## Second workspace (PAN-6619)

Proves that another Linear workspace can install the public app, run a delegation and revoke access without affecting the first. First run: 2026-12-28, passed ([PAN-6619](https://github.com/eltmon/overdeck/issues/6619); [evidence](../.pan/uat/pan-6619/live.md)). Before each evidence commit, run `node scripts/anywhere/linear-live-check.mjs scan .pan/uat/pan-6619`.

One overdeck.ai account and two test machines, set up as in [Prerequisites](#prerequisites). The main dashboard stays unchanged.

| | Machine A | Machine B |
| --- | --- | --- |
| Linear workspace | `Overdeck` (owns the app) | a new free workspace `Overdeck Check B`, team key `LCB` |
| Home and link | `~/.overdeck-linear-check`, `/tmp/odk-lc` | `~/.overdeck-linear-check-b`, `/tmp/odk-lcb` |
| Port, tmux socket, wrapper | 3411, `overdeck-lc`, `lc` | 3412, `overdeck-lcb`, `lcb` |
| Project | `llc`, `~/Projects/overdeck-linear-check` | `lcb`, a clone of a private GitLab repository of its own |

Start B from a copy of A's `config.yaml`, so both have `user_access: [glab]`. Do not copy A's `.overdeck.env`. Give B its own repository: two homes that register one repository are not equal, and the one that was started later only looks ([A second dashboard with its own home](CONFIGURATION.md#a-second-dashboard-with-its-own-home)). The first run used one repository for both, before that rule. Never copy `environment-id.json`, `account.json` or key files: B would then be A.

1. Sign both machines in (`pan account login`) and restart each server after its sign-in. `pan machines directory` lists three machines with no `machine_limit` error: the free limit is exactly three.
2. Baseline A: `lc pan integrations list --json` shows `active`, and a mention on an undelegated `LLC` issue gets "Looking into your comment on …". Record `installedAt`.
3. Create workspace B, team `LCB` and a personal API key. Move the key through the clipboard into `~/.overdeck-linear-check-b/.overdeck.env` as `LINEAR_API_KEY` (mode 0600), and restart B. Without it B has no key and cannot read `LCB-1`.
4. Turn **Public** on, if it is off: workspace `Overdeck` → Settings → API → OAuth applications → `Overdeck` → **Edit application** → **Public** → **Save**. This needs the operator's yes. The page shows secrets, so take no screenshot of it.
5. On B's dashboard (`http://127.0.0.1:3412`), open **Settings → Anywhere → Integrations → Install Linear** and pick workspace B on both Linear screens. `lcb pan integrations list --json` shows B's workspace `active` with B's environment id. The list is per account, so it shows A's install too; compare ids.
6. Delegate `LCB-1` to Overdeck. The session shows "Starting LCB-1 in …", `lcb pan status` shows the agent, and A starts no agent and records no request. Then `lcb pan kill LCB-1`.
7. In workspace B, open **Settings → Applications → Overdeck → Revoke access**. B's install leaves the list within two minutes.
8. A is still `active` with the same `installedAt`, and a new mention on `LLC` gets its reply.
9. Clean up: sign B out (`lcb pan account logout`) and remove its entry on `https://account.overdeck.ai/account`, matched by environment id. Stop both servers by the pids on 3411 and 3412, then their tmux servers.

**First run:** all checks passed. Linear showed no warning, review request or refusal. B's first activity came 0.7 s after the delegation, and B's install was gone 64 s after the revoke. Turning **Public** off again was not tried; Linear leaves the checkbox enabled.

**Traps:**

- A reboot removes the `/tmp/odk-lc*` links. `server.js` and `bin/pan` point into the workspace they were built in and break when it is removed.
- A server can start a backlog sequencer at boot; stop it with `pan kill`.
- Stopping a test server leaves its tmux server, and agent processes can outlive that too. Look for processes whose `OVERDECK_HOME` is the test home.
- Linear's first install screen can preselect another workspace of the signed-in user.
- A signed-out machine keeps its directory entry and its place under the machine limit until the account page removes it. `pan machines forget` removes only the machine that runs it.

## Cleanup

Stop the test machine by the pid that listens on port 3411. Keep its home, the install, the test workspace and the GitLab project for the next run. Revoke or rotate nothing unless the run leaked a secret; `scan` is the check.

## Findings (filed)

- [#6569](https://github.com/eltmon/overdeck/issues/6569): `pan start` reads delegated issues with the machine's personal Linear key, so one machine serves one Linear workspace. Its second part, that a test machine read `~/.overdeck.env`, is fixed by [#7850](https://github.com/eltmon/overdeck/issues/7850).
- [#6570](https://github.com/eltmon/overdeck/issues/6570): the start-failure text says "delegate the issue again", but Linear opens no new session on redelegation; a mention on the delegated issue does.
- [#6571](https://github.com/eltmon/overdeck/issues/6571): the backlog auto-sequencer uses `process.cwd()`; a dashboard started in a feature worktree commits `sequence.md` onto that branch.
- [#6572](https://github.com/eltmon/overdeck/issues/6572): pipeline membership refused projects that set only `issue_prefixes`. Since [#6605](https://github.com/eltmon/overdeck/issues/6605) it reads those prefixes for Linear and Rally projects.
- [#6573](https://github.com/eltmon/overdeck/issues/6573): a running dashboard ignores a CLI `pan account login` until restart.
- [#6574](https://github.com/eltmon/overdeck/issues/6574): the integration member list includes Linear app users.
