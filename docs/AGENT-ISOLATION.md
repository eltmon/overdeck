# Agent isolation (developer notes)

PAN-5754 keeps pipeline agents from acting as the operator on the dashboard. User-facing page:
[configuration/agent-isolation.mdx](../configuration/agent-isolation.mdx). Design and decisions (D-1 … D-19):
`.pan/drafts/PAN-5754.md` on the feature branch that shipped it.

## Who is isolated

`isIsolatedTokenRole(role)` (`src/lib/agent-isolation/config.ts`) is the one predicate: every token role except
`conversation` and `flywheel`. `isAgentIsolationActive(role)` adds the `agents.isolation.enabled` switch, read from
the global `config.yaml` only (`stripProjectSecurity` drops `agents.isolation` from `.pan.yaml`). Per-request code
(the Traefik trust check) uses `agentIsolationEnabled()`, which re-reads the file only when its mtime changes.

## The pieces

- **Agent token.** `ensureAgentMcpToken` writes each owner's token to
  `<home>/agent-tokens/<kind>/<id>/mcp-token` (0700/0600). `ensureIsolationToken` mints it whatever the MCP switch
  says and throws, so an isolated launch fails closed.
- **Policy.** `buildIsolationPolicy` (`agent-isolation/policy.ts`) is pure: `denyRead` (operator secret set plus
  masked socket dirs), `allowRead` (own token dir), `allowWrite` (workspace, `/tmp`, git common dirs, the
  `OVERDECK_HOME_WRITABLE_ENTRIES` allowlist, existing caches, `allow_write`), `denyWrite`, `maskedSocketDirs`,
  `mkdirBeforeLaunch`. `resolveIsolationPolicyInput` gathers the real paths (async only).
- **Claude Code settings.** `renderIsolationClaudeSettings` turns the policy into the `--settings` file: the sandbox
  block (`failIfUnavailable`, no unsandboxed retry, all Unix sockets, every domain), `Read(//…)`/`Edit(//…)` deny
  rules (bare and `/**`), and the PreToolUse write guard. `writeIsolationFiles` writes `claude-settings.json` and
  `policy.json` under `<home>/isolation/<kind>/<id>/`.
- **Write guard.** `sync-sources/hooks/agent-isolation-guard` (installed by `pan sync`): Edit/Write/MultiEdit/
  NotebookEdit allowed only under an `allowWrite` root and no `denyWrite` root, judged by the canonical path
  (`realpath -m`, or a node fallback where BSD `realpath` has no `-m`). It fails closed.
- **Launch.** `prepareAgentIsolation` (`agent-isolation/launch.ts`) checks `bwrap`/`socat` for a Linux Claude Code
  launch (D-12), mints the token, builds the policy and writes the settings. The launcher
  (`agent-isolation/launcher-lines.ts`) then creates the masked socket dirs, exports `OVERDECK_AGENT_TOKEN_FILE`,
  `OVERDECK_DASHBOARD_SOCKET`, `OVERDECK_ISOLATED=1` and `NODE_USE_ENV_PROXY=1`, unsets `OVERDECK_INTERNAL_TOKEN`,
  registers the root, and passes `--settings "$PAN_ISO_SETTINGS"`. Skill-override settings are merged into a
  per-launch copy (Claude Code keeps one `--settings` value). Every launch site calls `prepareAgentLaunchAccess`
  (`mcp/agent-injection.ts`); runtimes that build their own launch call `runtimeLaunchIsolation`
  (`agent-isolation/runtime-launch.ts`). The review sub-role's post-exit `pan` calls run with
  `env -u OVERDECK_AGENT_TOKEN_FILE` (D-15).
- **Credential helper.** `src/lib/dashboard-client/agent-credential.ts`: `dashboardAuthHeaders` (Bearer agent
  token when isolated, else the internal-token header) and `dashboardFetch` (agent socket first, TCP only on
  `ENOENT`/`ECONNREFUSED`/`EPERM`, never the internal token). Hooks use `PAN_AUTH_HEADER` from `pan-hook-lib.sh`.
- **Agent socket.** `installAgentApiSocket` (`src/dashboard/server/agent-api-socket.ts`) serves the HTTP app on
  `<home>/agent-api/dashboard.sock`. A Unix-socket request has no peer address, so it passes the gate only with a
  credential.
- **Self routes for hooks.** `routes/self-or-internal.ts`: hook and self-report routes accept the internal token or
  an agent token for its own subject (path `:id`, or the owner of the body's `session_id`); anything else for another
  agent is 403 `not-self`. Their `tell`/`operate` rows are in `route-scopes.ts`.
- **Forwarded verbs.** `POST /api/self/cli` (`routes/self-cli.ts`) runs a forwarded `pan` verb as a self job. The
  CLI calls `maybeForwardIsolatedVerb` (`src/cli/isolated-forward.ts`) before parsing.
- **Peer rule.** `src/dashboard/server/isolated-peer.ts`: for an uncredentialed loopback request, the dashboard
  finds the connection's inode in `/proc/net/tcp{,6}` and checks whether a process in a live root's tree holds it
  (D-10). Marked connections are not trusted local callers. Roots: `<home>/isolation/roots/<agentId>.json`, read by
  `readLiveRoots` (`agent-isolation/roots.ts`), which deletes stale entries. `POST /api/agents/:id/lifecycle` with
  `x-overdeck-pty-token` is exempt (`ISOLATED_PEER_SELF_AUTH_ROUTES`).
- **Traefik.** While isolation is on, `localPeerKind` never answers `traefik` (D-11); the mint answers 401
  `isolation-sign-in`.
- **Codex.** `codexLaunchPermissions` (`agent-isolation/codex.ts`) clamps `full-access` to `workspace` for isolated
  launches.
- **Gate admission.** Admission records carry `pidNs`; a record from another PID namespace is alive until
  `staleMs` (`cloister/quality-gate-admission-pidns.ts`).
- **Doctor.** `checkAgentIsolation` (`src/cli/commands/doctor-agent-isolation.ts`) and the `agentIsolation`
  harness capability (`os-sandbox`, `write-sandbox`, `harness-default`, `none`).

## Adding a forwarded verb

1. Add a row to the family file in `src/dashboard/server/services/self-cli-verbs/` (`core`, `messaging`,
   `planning`, `review`, `swarm`, `misc`). Read the verb's commander definition first.
2. List only the roles that run it. Set `issuePositional` or `issueFlag` when the verb names an issue.
3. Allow flags exactly as the verb defines them, minus anything that selects another agent, issue, session, model
   or harness, or that forces or bypasses a gate. A flag the verb reads as a file is `workspacePath`; a path
   positional goes in `pathPositionals` and must be the last positional.
4. Mark `longRunning` for verbs that wait on other work, `stdin` for verbs that read their input from stdin.
5. Add the verb to the coverage table in `src/dashboard/server/__tests__/self-cli-coverage.test.ts` and a row case
   to `self-cli-route.test.ts`.

## Probes (Claude Code 2.1.335, Linux, 2026-12-03)

| # | Setting | Observed |
|---|---|---|
| P1 | `denyRead` on a directory | masked (`ENOENT`) |
| P2 | `denyWrite` inside `allowWrite` | deny wins |
| P4 | default Unix sockets | every `connect()` is `EPERM` |
| P5 | `allowUnixSockets` paths on Linux | no effect |
| P6 | `allowAllUnixSockets` + `denyWrite` on the dir | connect **succeeds** |
| P7 | `allowAllUnixSockets` + `denyRead` on the dir | blocked |
| P8 | `allowRead` inside a `denyRead` dir | that subdirectory is readable |
| P10 | sandbox proxy to `127.0.0.1:3011` | HTTP 200: the proxy reaches host loopback |
| P12 | `deniedDomains` with CIDR | ignored |
| P13 | process view | own PID namespace |
| P14 | Node `fetch` | needs `NODE_USE_ENV_PROXY=1` |
| P15 | git with the common dir writable, `hooks/` and `config` denied | commit works; hooks and config writes fail |
| P17 | `Read(/abs)` deny rule | does not match (single `/` is relative) |
| P18 | `Read(//abs)`, `Edit(//dir/**)` | block the file tools even when a hook answers allow |
| P20 | sandbox `denyRead` vs the Read tool | the Read tool still reads; file tools need their own rules |
| P23 | Codex `workspace-write` | reads secrets; HOME writes blocked |

Hooks, stdio MCP servers and the status line run outside the sandbox. Without bubblewrap or socat Claude Code runs
unsandboxed unless `sandbox.failIfUnavailable` is set.

## Residual risks

R-1 … R-9 are listed on the user page. Each needs its own issue; none is closed by this design. The page also
lists three gaps the plan critique left open: the external handoff author is not isolated (the forwarded handoff
itself is pinned to `--role=work` and the caller's issue), root registration fails open when the launcher cannot
write its record, and a `workspacePath` value is checked before the self job opens it (a symlink swap in between
is possible).

## Planning checkpoints

- CP-1 (live verification): not run in the implementing session; this host has no `socat`.
- CP-3: `git push -u` with `.git/config` unwritable still pushes and exits 0 (only the upstream write fails), so
  work agents need no change.
- CP-5: codex-cli 0.173 offers no read-deny setting; Codex stays `write-sandbox`.
- CP-6: `muse sandbox --help` documents only Windows setup; no read-deny paths to record.
- CP-7: nothing under `src/lib/remote` copies the internal token to a Fly VM, and remote launches carry no
  isolation.
