# Linear agent live check (E-AC-1 to E-AC-8)

How to run the Linear agent's acceptance criteria ([PAN-6140](https://github.com/eltmon/overdeck/issues/6140), epic [PAN-6139](https://github.com/eltmon/overdeck/issues/6139)) against the real Linear and the deployed connect Worker, and what the first run found ([PAN-6150](https://github.com/eltmon/overdeck/issues/6150), 2026-12-14, branch `feature/pan-6150`). Each section gives the commands, the expected output, the cleanup and that run's status. The evidence files are in `.pan/uat/pan-6150/` on that branch; `.pan/uat/pan-6150/README.md` is the summary table.

Evidence names no person and holds no secret: only Linear ids, timestamps, HTTP statuses and Overdeck's own fixed texts. Before every evidence commit, run `node scripts/anywhere/linear-live-check.mjs scan .pan/uat/pan-6150`; it must exit 0.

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
  - `config.yaml` = the main config with `integrations.linear.delegation: true`, no `tracker_keys.linear` at first, and `traefik.enabled: false`;
  - `projects.yaml` with only the test project (`tracker: linear`, `issue_prefix` and `issue_prefixes` set to the team key, a private GitLab `gitlab_repo`, `quality_gates` that run `true`). Set `issue_prefix` too: pipeline membership ignores `issue_prefixes` ([#6572](https://github.com/eltmon/overdeck/issues/6572));
  - signed in with `lc pan account login`; restart the test server after the sign-in so it joins the directory ([#6573](https://github.com/eltmon/overdeck/issues/6573)).
- A second Linear user in the test workspace who stays off the allowlist (E-AC-6 and the member check). The first run used a Gmail plus alias; the operator passed Linear's human check and entered the emailed code.
- The test workspace's personal API key in a 0600 file, for `timeline` and `probe`, and later as the test machine's `tracker_keys.linear` (IC-4).
- Secrets move from Linear's copy buttons through the desktop clipboard into a 0600 file or `wrangler secret put` on stdin, never printed (`xclip -selection clipboard -o | npx wrangler secret put <NAME>`), or from `request_secret` files.

## Install and revocation (D-6140-20, member check)

1. `lc pan integrations install --json`, open the link, approve both Linear screens (identify, then the app-actor scopes). `lc pan integrations list --json` shows the install `active` with the test machine's environment id.
2. Two minutes later the install is still listed: revoking the identify-step token does not uninstall.
3. `lc pan integrations allow "<second user's exact name>"` and `disallow` both exit 0; the members route answers.
4. Linear → Settings → Applications → Overdeck → Revoke access. Within 2 minutes `lc pan integrations list` shows no install. Install again; that install time starts E-AC-8's 24 hours.

**Status (2026-12-14): passed.** Still listed after 2 min 4 s; gone 64 s after the revoke; reinstalled `15:30:34.913Z`. The member list includes Linear's app users ([#6574](https://github.com/eltmon/overdeck/issues/6574)). Evidence: `install.md`.

## E-AC-1: delegation starts the agent; first activity within 10 s

Create an issue in the mapped team and delegate it to Overdeck. Run `timeline <session> --key-file <key>` and `lc pan status`.

**Status: passed.** First agent activity 1033 ms (start failed for want of a key, IC-4) and 897 ms (started); `planning-llc-1` ran. Evidence: `e-ac-1.md`.

## E-AC-2: offline target queues, then starts on reconnect

Stop the test machine by the pid that listens on 3411. Delegate an issue; the session shows "Queued: `<label>` is offline. Work starts when it reconnects (within 24 hours)." Start the test machine again; the session shows "Starting `<ID>` in `<project>`."

**Status: passed.** Queued after 1057 ms; started 1216 ms after the test server listened again. Evidence: `e-ac-2.md`.

## E-AC-3: a question becomes an elicitation; a Linear reply answers it

With the issue's agent running, `lc pan tell agent-<id> "… ask the operator with pan ask which word …: alpha or beta …"`. Pick an option in Linear's session panel (chip, then **Continue**). The session shows "Sent your answer to the agent working on `<ID>`.", and the agent continues.

**Status: passed.** Elicitation 14 s after the tell; "Sent your answer…" 3115 ms after the pick; `beta` pushed and merged. Evidence: `e-ac-3-4.md`.

## E-AC-4: the merge request link shows; merge posts a final response

When the pipeline opens the merge request, the session shows "`<ID>` is in review: [!n](…)" and a "Merge request !n" link. Merge it (`glab mr merge <n> --yes` in the test repository). The session shows "Merged [!n](…). `<ID>` is done."

**Status: passed.** The final response came 448 s after the merge. Evidence: `e-ac-3-4.md`.

## E-AC-5: stop from Linear

With an agent running, press **Stop agent** in Linear's session panel. The session shows "Stopped `<ID>`. The workspace and branch are kept." and `lc pan status` shows the agent `stopped`.

**Status: passed** (2022 ms). Evidence: `e-ac-5-6.md`.

## E-AC-6: a non-allowlisted user is refused

Signed in to Linear as the second user, delegate an issue. The session gets one response: "Only people on this workspace's Overdeck allowlist can use Overdeck here. Ask `<installer>` to add you in Overdeck Settings → Anywhere → Integrations." No agent or workspace appears on the test machine.

**Status: passed** (726 ms). Evidence: `e-ac-5-6.md`.

## E-AC-7: signature refusals and logs

Run `npx wrangler tail overdeck-connect --format json > <scratch>/tail.json` in the background (in `services/connect`). Run `health --webhook-secret-file <file>`, delegate an issue, reply once in its session, stop it. Stop the tail and run `scan <scratch>/tail.json`; it must exit 0. Commit only a summary, never the tail.

**Status: passed.** Bad signature and stale webhooks answer 401; each webhook logs one line with `frame` and `outcome` only; scan of the 20 events finds nothing. Evidence: `e-ac-7.txt`.

## E-AC-8: a token after the first one expires

At least 24 h 10 min after the reinstall, mention Overdeck again on the never-delegated issue. The session shows "Looking into your comment on `<ID>` in `<project>`.", which needs a token the Worker refreshed. `git grep -n "api.linear.app/oauth" -- src` finds nothing: machines never refresh. Encryption at rest is proven by `tests/integration/services/connect/miniflare-linear.test.ts` (AC-6140-4).

**Status: see `e-ac-8.md`** (the check is due at or after `2026-12-15T15:40:35Z`).

## Mention (FR-2)

Comment `@overdeck <question>` on an issue that is not delegated. The session shows "Looking into your comment on `<ID>` in `<project>`." and then the conversation's answer as a response; nothing starts.

**Status: passed** (answer after 11.1 s). Evidence: `mention.md`.

## IC-1 to IC-4

- **IC-1** (`issue(id:)` returns `delegate`): **passed**, `probe` (`e-ac-1.md`).
- **IC-2** (`[CandidateRepository!]!`): **passed**. Linear rejects the old `CandidateRepositoryInput` with "Unknown type". With no suggestions, the project question orders options by key (`ic-2-3.md`).
- **IC-3** (where a picked `select` option arrives): a plain `prompt` activity whose `content.body` is the option's **value**, with no `signal`. The decoder already reads `content.body`; the fixture test `prompted select pick decodes as the observed Linear payload` pins the shape (`ic-2-3.md`).
- **IC-4** (does `pan start` need the machine's personal Linear key?): **yes**. `pan start` reads the issue with this machine's one Linear key, not with the app token; with another workspace's key it fails "Entity not found: Issue" ([#6569](https://github.com/eltmon/overdeck/issues/6569), `e-ac-1.md`).

## Cleanup

Stop the test machine by the pid that listens on port 3411. Keep its home, the install, the test workspace and the GitLab project for the next run. Revoke or rotate nothing unless the run leaked a secret; `scan` is the check.

## Findings (filed)

- [#6569](https://github.com/eltmon/overdeck/issues/6569): `pan start` reads delegated issues with the machine's personal Linear key, so one machine serves one Linear workspace; `~/.overdeck.env` is read from the home directory, not `OVERDECK_HOME`.
- [#6570](https://github.com/eltmon/overdeck/issues/6570): the start-failure text says "delegate the issue again", but Linear opens no new session on redelegation; a mention on the delegated issue does.
- [#6571](https://github.com/eltmon/overdeck/issues/6571): the backlog auto-sequencer uses `process.cwd()`; a dashboard started in a feature worktree commits `sequence.md` onto that branch.
- [#6572](https://github.com/eltmon/overdeck/issues/6572): pipeline membership refuses projects that set only `issue_prefixes`.
- [#6573](https://github.com/eltmon/overdeck/issues/6573): a running dashboard ignores a CLI `pan account login` until restart.
- [#6574](https://github.com/eltmon/overdeck/issues/6574): the integration member list includes Linear app users.
