# Jira sign-in live check

How to prove, against production, that Jira sign-in through overdeck.ai works for people outside Overdeck's own Atlassian organization. The checks run with `scripts/anywhere/jira-live-check.mjs` (pure logic in `scripts/anywhere/jira-live-check-lib.mjs`, tests in `tests/unit/scripts/jira-live-check.test.ts`). The rollout steps they belong to are in [CONNECT-SERVICE.md](CONNECT-SERVICE.md), "Jira rollout checklist (PAN-6924)". The plan is `.pan/drafts/PAN-6928.md`.

## Status (2026-12-21, [PAN-6928](https://github.com/eltmon/overdeck/issues/6928))

- The production Atlassian app `Overdeck` exists (resource-level, three Jira scopes, one callback, sharing off). `JIRA_CLIENT_ID` and `JIRA_CLIENT_SECRET` are set on `overdeck-connect`.
- Both Workers run the PAN-6924 and PAN-6957 code (`overdeck-account` `1fc70676`, `overdeck-connect` `7bd89e8b`). New Jira sign-ins are paused with `JIRA_INSTALLS_PAUSED`, so `/healthz` reports `jira: false`.
- The operator chose to release without the live check, so the D-3 probe, the external-account check and the renewal and revoke checks below have **not** run. PRD 6924 D-3 (whether two refresh chains of one person stay independent) is still open.
- Before sharing can be turned on, Overdeck needs a privacy policy and terms page ([eltmon/overdeck-landing#18](https://github.com/eltmon/overdeck-landing/issues/18)). Atlassian's personal-data duty ([PAN-6978](https://github.com/eltmon/overdeck/issues/6978)) is answered: this Worker keeps no name, account id or account id hash for a Jira sign-in, only the site, the cloudId, the machine, times and both tokens as ciphertext; a machine that tracks Jira issues keeps assignee, reporter and requester names on its own disk only (`cache.db`, `jira-delegations.json`), never sent here. The Atlassian console's hint for "Does your app store personal data?" says yes when an app copies and stores personal data tied to an account id, or caches it for more than 24 hours; the operator answers that question, this doc only states what each side keeps.
- Evidence: `.pan/uat/pan-6928/` on the PAN-6928 branch.

**To turn Jira on:** deploy a connect Worker built from a commit that has PAN-6978, then enable sharing in the Atlassian console, then run `npx wrangler secret delete JIRA_INSTALLS_PAUSED` in `services/connect`. Then `jira-live-check.mjs health` must print three `ok` lines.

## Rules the tool keeps

- Each output line is `ok   <step>` or `FAILED <step>: <detail>`. The exit code is 0 when every step passed and 1 otherwise.
- Every command sends a fixed set of requests, once each, and retries none.
- Secrets (client id and secret, grants, the dashboard's internal token) come only from files. Nothing prints a token, a code or a response body.
- The sign-in URL's scopes are a literal list in the library: `read:jira-work write:jira-work read:jira-user offline_access`, the same as production's `JIRA_SCOPES` (`services/connect/src/integrations/jira-api.ts`).

## Identities and sites

| Identity | Atlassian account | Atlassian organization | overdeck.ai account | Browser profile |
| --- | --- | --- | --- | --- |
| Person A (publisher) | the operator's | owns the apps | the operator's | the default profile |
| Person B (external) | a new account, not in Person A's organization | none | a new free account (no plan, no organization) | `jira-check-b` |

| Site | Members | Used by |
| --- | --- | --- |
| S1, a new free Jira site with project `ODK` | Person A (admin), Person B (invited) | the probe (C1, C3), the test-site and external checks |
| S2, a new free Jira site with project `ODK` | Person A | the probe (C2), the external check |

Never use a customer's site, or a Mind Your Now or Auricle site. Evidence names no person: write `<person-a>` and `<person-b>`.

## Test machines

Each person needs their own machine, because an install is keyed by the overdeck.ai account and the environment id. Run two extra dashboards on one host, never the main one:

| Machine | Home | Port | tmux socket |
| --- | --- | --- | --- |
| A | `~/.odk-ja` | 3421 | `overdeck-ja` |
| B | `~/.odk-jb` | 3422 | `overdeck-jb` |

Each home has a `run` wrapper (mode 0700) that clears the main dashboard's environment and sets its own: `exec env -u OVERDECK_INTERNAL_TOKEN -u OVERDECK_AGENT_ID -u OVERDECK_DASHBOARD_SPAWNED_BY -u DASHBOARD_URL OVERDECK_HOME=<home> API_PORT=<port> PORT=<port> OVERDECK_DASHBOARD_URL=http://127.0.0.1:<port> OVERDECK_TERMINAL_BACKEND=tmux OVERDECK_TMUX_SOCKET_NAME=<socket> OVERDECK_ANYWHERE_SUPERVISOR=1 OVERDECK_TELEMETRY=0 "$@"`. Start the server with `<home>/run setsid nohup node <home>/server.js >> <home>/server.log 2>&1 &`, where `server.js` links to a built `dist/dashboard/server.js`. The wrapper holds no key: a dashboard with its own home drops the tracker variables of its shell at start, and a test key, if a check needs one, goes into its own `<home>/.overdeck.env` (mode 0600). See [A second dashboard with its own home](CONFIGURATION.md#a-second-dashboard-with-its-own-home). Copy the main `config.yaml` without `tracker_keys`, and give each `projects.yaml` only project `odk` (`tracker: jira`, `issue_prefix: ODK`, `jira.site` set to S1) with a folder and a repository that the other machine does not register; otherwise machine B only looks. Sign each machine in with `<home>/run pan account login`. `GET /api/environment` on 3011, 3421 and 3422 must report three different environment ids. Stop a test machine by the pid listening on its port.

## Commands

### health

```bash
node scripts/anywhere/jira-live-check.mjs health [--connect <url>] [--account <url>]
```

Three requests to production (the defaults) or to the given Workers:

| Step | Request | Pass |
| --- | --- | --- |
| `healthz` | `GET <connect>/healthz` | 200 with `jira: true` |
| `jira-install` | `GET <connect>/i/jira/install` (no state) | 400, the expired-link page. 503 means the Jira secrets are missing or sign-in is paused. |
| `owner-check` | `GET <account>/auth/connect-install` (no parameters) | 400. 404 means the PAN-6957 account Worker is not deployed. |

Run it with `node scripts/anywhere/linear-live-check.mjs health` and `node scripts/anywhere/smoke-hosted.mjs` after every deploy of either Worker.

### consent

```bash
node scripts/anywhere/jira-live-check.mjs consent --client-file <p> --secret-file <p> --out <grant-file> [--port 8719]
```

The D-3 probe's sign-in, straight against Atlassian with no Worker, using a private dev app whose only callback is `http://localhost:8719/callback`. It prints the sign-in URL (built like production's, with a random `state`), listens on `localhost:<port>` (127.0.0.1 and ::1 only) for one callback for up to 10 minutes, checks `state`, exchanges the code, and writes `{ access_token, refresh_token, expires_at }` to `--out` with mode 0600. It prints `sites=<n>`, each cloudId with its scopes, and `expires_in`. Create the grant directory (`~/.overdeck-jira-check/grants`, mode 0700) first: the code is single-use, and a failed write after the exchange would leave an unrecorded chain at Atlassian.

### resources

```bash
node scripts/anywhere/jira-live-check.mjs resources --grant-file <p>
```

Reads `accessible-resources` with the stored access token and prints the site count and cloudIds.

### refresh

```bash
node scripts/anywhere/jira-live-check.mjs refresh --client-file <p> --secret-file <p> --grant-file <p>
```

Refreshes one chain and writes the rotated tokens back (mode 0600). It prints the status and `expires_in`. A failed refresh leaves the file unchanged. Never run two refreshes on one grant file at once. If a refresh ends `unreachable`, the rotated token may be lost: record it and start that chain again with a new consent, rather than judging D-3 on it.

### exercise

```bash
node scripts/anywhere/jira-live-check.mjs exercise --dashboard <url> --token-file <home>/internal-token --workspace <64-hex id> --project ODK
```

Runs one grant's Jira calls through the machine's own `POST /api/anywhere/integrations/jira/request` route (the path every non-dashboard Overdeck process uses) with the `x-overdeck-internal-token` header, in this order:

1. `GET /rest/api/3/myself`
2. `POST /rest/api/3/issue` (project `<KEY>`, type `Task`, summary `odk check <ISO time>`)
3. `GET /rest/api/3/issue/<key>`
4. `POST /rest/api/3/issue/<key>/comment`
5. `GET /rest/api/3/issue/<key>/transitions`
6. `POST /rest/api/3/issue/<key>/transitions` to the first transition listed
7. `POST /rest/api/3/issue/<key>/remotelink` (`https://example.com/odk-check`)

It stops at the first call that is not 2xx. A refusal from the dashboard prints its code, for example `dashboard HTTP 409 reconnect_required`. Each line shows the method, the path template, the status and the created key, never a body.

### scan

```bash
node scripts/anywhere/jira-live-check.mjs scan .pan/uat/pan-6928
```

Fails when a file holds a JWT, the words `access_token`, `refresh_token`, `client_secret` or `Authorization:`, an Atlassian API token (`ATATT`), or a run of 40 or more `[A-Za-z0-9_-]` characters that is not all hex. It prints file names, line numbers and the pattern only. Hex is allowed because `jiraWorkspaceId` is 64-character hex. Long hyphenated names (a branch name, a spec file name) also trip the last rule, so write them shorter in evidence.

## The D-3 probe

Settles PRD 6924 D-3 before Jira is offered to anyone. Use a private dev app named `Overdeck Jira probe` with the three Jira scopes, resource-level access and the callback `http://localhost:8719/callback`.

1. Consent C1 for S1, then C2 for S2, then C3 for S1 again (the "second machine"). After each consent, run `resources` on every older chain.
2. Refresh in the order C1, C2, C3, C1, C2, C3, always with the newest rotated token. After each refresh, run `resources` on that chain.

**Pass:** each consent's own answer lists exactly one site, the one chosen at Atlassian. No older chain's site list changes after a later consent. All six refreshes answer 200, and each chain still lists only its own site. **On a fail:** stop the rollout and change the install store to one install per Atlassian account per machine with a site list.

Afterwards delete the dev app and remove `~/.overdeck-jira-check/grants/` and the dev secret files by literal path.

## The external check

1. With machine A on S1 before sharing (Settings → Tracker Keys → **Connect Jira**), run `exercise` and `~/.odk-ja/run pan issues --tracker jira`.
2. Enable sharing. As Person B on machine B (profile `jira-check-b`), connect S1 and copy the consent screen's warning text exactly. As Person A on machine A, connect S2. Run `exercise` on all three grants.
3. Owner check: start a sign-in on machine A and open its link in profile `jira-check-b`. It must show "This sign-in link belongs to a different overdeck.ai account" and connect nothing.
4. Renewal, revoke, reconnect, disconnect: wait more than `expires_in + 300` seconds and run `exercise` again; remove the app under Person B's Atlassian **Connected apps** (judge the revoke on a call after one more token lifetime); reconnect; disconnect. Person A's grants must keep working after each step.

## Evidence

Each step writes one file under `.pan/uat/pan-6928/` (for example `preflight.md`, `production-app.md`, `secrets.md`, `health.txt`, `review.md`), with ids, statuses, timestamps and Overdeck's own texts only. `README.md` summarizes them and is posted on the issue. Run `scan` on the directory before every commit.
