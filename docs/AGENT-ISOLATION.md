# Agent isolation (developer notes)

PAN-5754 keeps Claude Code pipeline agents from acting as the operator on the dashboard, except for the residual
risks listed on the user page. User-facing page:
[configuration/agent-isolation.mdx](../configuration/agent-isolation.mdx). Design and decisions (D-1 … D-19):
`.pan/drafts/PAN-5754.md` on the feature branch that shipped it.

**Scope: layer 1.** Except for the residual risks listed below, it stops an isolated Claude Code pipeline agent's
own tool calls from reading operator credentials or reaching operator-only services. It does not yet stop Overdeck's own processes from running agent-edited files outside the
sandbox (the verification gate, workspace installs, the `pan reload` build, the `pan done` contract gates), and it does not sandbox agents on
non-Claude harnesses. Both are [epic #6004](https://github.com/eltmon/overdeck/issues/6004).

## Who is isolated

`isIsolatedTokenRole(role)` (`src/lib/agent-isolation/config.ts`) is the one predicate: every token role except
`conversation` and `flywheel`. `isAgentIsolationActive(role)` adds the `agents.isolation.enabled` switch, read from
the global `config.yaml` only (`stripProjectSecurity` drops `agents.isolation` from `.pan.yaml`). Per-request code
(the Traefik trust check) uses `agentIsolationEnabled()`, which re-reads the file only when its mtime changes.

PAN-6196 adds a settings door, `src/lib/agent-isolation/settings.ts`
(`GET`/`PUT /api/agent-isolation/settings`, admin-only, path-scoped writes with `setIn`): 400 for an
`allow_write` entry the launcher would drop (the shared `allowWriteEntryProblem` in `config.ts`, used by both
the launcher's read and the door), 422 for a syntax error or a malformed `agents`/`agents.isolation` block. The
code default lives in one place, `AGENT_ISOLATION_DEFAULT_ENABLED` in `config-yaml/schema-agent-isolation.ts`.
The seeder, `src/lib/agent-isolation/explicit-default.ts` (`ensureAgentIsolationEnabledExplicit`), runs from
`pan install` and `pan sync` and writes `agents.isolation.enabled` with that default only when the key is
absent — it never changes a present value and never throws.

`isIsolatedAgentCredential` (`src/lib/agent-isolation/config.ts`) is the credential half of the rule, shared by
`isolatedCallerOf` and the MCP transports (PAN-6304): a tool whose every route the fence refuses sets
`fencedForIsolated` on its `OverdeckTool`, and `visibleTools` hides it from an isolated token's `tools/list`,
instead of offering a tool that can only ever answer HTTP 403. `src/dashboard/server/__tests__/isolated-mcp-tools.test.ts`
proves marker ⇔ always fenced for every `audience: 'any'`, non-`approve` tool: it drives each tool's real route
against the real fence and fails if a marked tool has an unfenced request or an unmarked tool has none. Agent-only
and `approve` tools have no marker check there. `pan mcp serve` computes the flag once at start, not
per request — a stdio server serves one caller for its whole life.

A Chrome helper (`pan worker run --chrome`, PAN-7838) is refused while isolation is active for the role `worker`: it
acts in the operator's own Chrome, which is outside the sandbox. `chromeHelperRefusal`
(`src/lib/agents/worker/chrome.ts`) names the way that stays open, `request_sign_in` with `browser: 'overdeck'`.

## The pieces

- **Agent token.** `ensureAgentMcpToken` writes each owner's token to
  `<home>/agent-tokens/<kind>/<id>/mcp-token` (0700/0600). `ensureIsolationToken` mints it whatever the MCP switch
  says and throws, so an isolated launch fails closed.
- **Policy.** `buildIsolationPolicy` (`agent-isolation/policy.ts`) is pure: `denyRead` (the operator secret set
  (`OVERDECK_HOME_SECRET_ENTRIES`), with `chat-files/`, where the files of chat messages wait for the owner's yes (PAN-7891),
  `managed-bot-files/`, the files in chats with managed bots (PAN-8188), and `managed-bot-memory/`, their instructions and notes (PAN-8189),
  Overdeck's databases, the Overdeck home secrets found at launch (`OVERDECK_HOME_SECRET_ENTRIES_WHEN_PRESENT`:
  `mcp-relay/`, `push/vapid.json`, `browser/profiles/`, `browser/passwords/`, `bridge-tokens/`, `shared-sessions.json`,
  `sprite-token.json`, `triggers.json`, `voice-settings.json`, `tailscale/state/`,
  `transcript-preservation/password`), the home credentials and browser profiles found at launch
  (`HOME_SECRET_ENTRIES`) and the masked socket dirs), `allowRead` (own token dir, `~/.ssh/known_hosts` and
  `config`), `allowWrite` (workspace, `/tmp`, only
  `GIT_COMMON_WRITABLE_ENTRIES` of each shared git dir plus the agent's own worktree git dir, the
  `OVERDECK_HOME_WRITABLE_ENTRIES` allowlist, the private cache, `allow_write`), `denyWrite` (adds, by name, every
  top-level entry of the common dir present at launch except the data dirs, every other worktree's dir, the own
  worktree dir's `config.worktree`, `commondir` and `gitdir`, and a plain clone's whole git dir; Claude Code
  mounts a worktree's common dir writable itself, P29), `maskedSocketDirs`, `mkdirBeforeLaunch`,
  `createBeforeLaunch` (the shared and own `config.worktree`, created empty so their denies apply to a real
  file) and `allowAllUnixSockets` (only with `allow_docker`). A deny on a missing path makes it unreadable inside
  the sandbox, and git reads missing `commondir` and `shallow`, so `commondir` gets a `.` placeholder
  (created with noclobber, never overwritten or followed through a symlink; `.` names the git dir itself) and is
  denied, `shallow` gets none, and no other missing name is denied (R-13). A `*.lock` entry in the snapshot is never
  denied (`isGitLockName`, #6110): it is a host git's transient lock, and a deny on it after git removed it makes the
  sandbox leave an empty read-only mount point on the host that blocks every host git taking that lock.
  `resolveIsolationPolicyInput` removes such a leftover at launch (`removeStaleLockPlaceholders`: a top-level `*.lock`
  that is a regular file, 0 bytes, with no write bit, older than 10 s; git's own locks are owner-writable). `commondirProblem`
  (`agent-isolation/commondir-check.ts`) refuses an isolated launch when a repo's main git dir holds a
  `commondir` that is not a regular file holding `.` (a trailing newline is fine): `prepareAgentLaunchAccess` runs
  it before the MCP token and `prepareAgentIsolation` before the isolation token, so a refused launch mints
  nothing. The main git dir is found from the filesystem (`mainGitDirOf`), never through git, which would itself
  follow that `commondir`; `pan doctor` reports the same per registered project. Overdeck creates no `rr-cache` (an
  existing one is denied as an entry), and `bash-env.sh` sets `rerere.enabled=false` in the sandboxed git's
  `GIT_CONFIG_*` entries, overriding an entry for the same key (`SANDBOX_GIT_CONFIG`); a hand-made `rr-cache` is
  like any new top-level file (R-13).
  `resolveIsolationPolicyInput` gathers the real paths (async only), including `--git-dir` and `--git-common-dir`
  per repo root. It checks both when-present lists at launch (PAN-6231), so no deny names a missing path; an
  entry created later is denied from the agent's next launch. `HOME_SECRET_ENTRIES` names every known browser
  profile location (native, snap, flatpak, macOS, the desktop app's `userData`) and the desktop keyrings,
  because a browser profile is a credential store. A `*` is supported only at the end of an entry, so flatpak
  ids are listed one by one. The list names known credential stores; a credential
  anywhere else stays readable. `~/.git-credentials` is left out because a git `store` helper reads it to push
  (`push-credential.ts`).
- **Transcripts and the env file (PAN-7023).** Two kinds of read are held by two controls. A Bash command, and so the
  `pan` CLI in it, is held by the sandbox's `denyRead`. The Read tool and `@file` mentions run in the harness process
  and are held by the `Read(…)` rules. What Claude Code reads for itself at start, resume and compaction (transcripts,
  the `MEMORY.md` index) is held by neither, and hooks run outside the sandbox, so none of them changes.
  - *Policy.* `denyRead` holds `~/.claude/projects` always (created by the launcher when missing), and
    `HOME_TRANSCRIPT_ENTRIES` (`src/lib/runtimes/storage/home-transcripts.ts`; add a new harness's store there) and
    `.overdeck.env*` when present. An `OVERDECK_HOME` other than `~/.overdeck` has an env file and a `glab` folder of its
    own, and both are denied there too (PAN-7850). `OVERDECK_ISOLATED=1` stays the mark of a sandboxed agent, set by the
    launcher; `OVERDECK_HOME` alone separates dashboards
    ([CONFIGURATION.md](CONFIGURATION.md#a-second-dashboard-with-its-own-home)). The conversation search index is denied at `~/.overdeck/conversations/embeddings.db`
    and at `conversationSearch.dbPath` (`searchIndexPaths`), because its default path does not follow
    `OVERDECK_HOME` (PAN-7048). `allowRead` holds the agent's own project directory, named after the launch
    directory and its real path: Claude Code saves tool output over its size limit there and tells the agent to read
    it. Transcripts and output of its subagents, worktree subagents included, lie inside it, and an agent launched in an item worktree has that worktree's directory.
  - *Read rules.* A deny rule has no exception in Claude Code (P42), and a rule on `~/.claude/projects` would hide
    the agent's own output. So `transcriptReadRules` renders the complement: for each prefix of the own name, the
    names that end there or go on with another character. About two rules per character, and they cover directories
    created later. Only this root gets an exception; every other `denyRead` entry keeps its plain rules, so
    `allowRead` never opens anything to the file tools.
  - *The env file.* The sandbox shows a denied file as an unreadable device that exists, so code that checks
    `existsSync` and then reads throws. Use `readOverdeckEnvText()` (`src/lib/env-loader.ts`), which answers null.
    `overdeckEnvSettings()` passes the settings `pan` needs into `bash-env.sh` by name, each only when it is not set
    already. **Never add a key or a token to that list.** The launcher unsets `OVERDECK_EVENTS_TOKEN`.
  - *The events token.* The gate and the events route ask who the caller is before they accept
    `OVERDECK_EVENTS_TOKEN`: `isFromIsolatedPeer` is true for a connection an isolated process tree owns (to loopback or
    to any of this machine's own addresses) and for every connection on the agent socket.
    `findConnectionInode` also matches a connection whose source address Docker's address translation rewrote.
    Own addresses are all of `127.0.0.0/8`, `::1` and every interface address (`isOwnMachineAddress`).
    `canonicalIp` gives socket, `/proc` and interface addresses one spelling, without the IPv6 zone (PAN-7048).
- **Private caches.** `agentCacheEnv` (`agent-isolation/cache-env.ts`) points package managers at
  `<home>/agent-caches/<kind>/<id>/` for a Claude Code launch, through `bash-env.sh` in the isolation dir, which the
  launcher names in `CLAUDE_ENV_FILE`: sandboxed Bash sources it, hooks and MCP servers never see it.
  `revokeAgentMcpTokens` deletes the cache, so it lives as long as the token.
- **Claude Code settings.** `renderIsolationClaudeSettings` turns the policy into the `--settings` file: the sandbox
  block (`failIfUnavailable`, no unsandboxed retry, Unix sockets per `allowAllUnixSockets`, every domain),
  `Read(//…)`/`Edit(//…)` deny rules (bare and `/**`), Overdeck's own workspace hooks and deny rules (next item),
  and the PreToolUse write guard. `writeIsolationFiles` writes `claude-settings.json` and
  `policy.json` under `<home>/isolation/<kind>/<id>/`.
- **No project settings (PAN-6284).** Claude Code reads project settings, `.mcp.json`, skills and agents from the
  session's directory and runs their commands outside the Bash sandbox (P36), and those files come from commits an
  agent can make. So `isolationSettingsArg` adds `--setting-sources user` to every isolated Claude Code command: only
  user settings and the `--settings` file apply, however a project file reached the directory (a write, a checkout, an
  item worktree cut from the agent's commit). What the project source used to carry is supplied another way:
  - *Overdeck's hooks and deny rules.* `overdeckClaudeSettings` (`agent-isolation/overdeck-settings.ts`) puts the
    memory `turn` hook and the caveman hooks (`overdeckWorkspaceHooks`) and `OVERDECK_INFRA_DENY_PATTERNS` into the `--settings` file.
    They are built from Overdeck's code and config. **Never build them from the workspace's `.claude/settings*.json`:**
    that would run the file's hooks after all. New Overdeck config for a workspace's project settings must be added
    there too, or isolated agents will not have it. `apiKeyHelper` (`setupCredentialFileAuth`) is not: no provider
    uses `credential-file` auth today.
  - *`CLAUDE.md`.* `writeProjectInstructions` (`agent-isolation/project-instructions.ts`) copies `CLAUDE.md` and
    `.claude/CLAUDE.md`, from the repository's top directory down to the launch directory, into
    `<home>/isolation/<kind>/<id>/project-instructions.md`, and `launcher-context.ts` appends that copy to the system
    prompt. It reads outside the sandbox, so a file whose real location is outside the repository is skipped, judged
    on the open file; so is one over 256 KiB. `@path` imports are not expanded. `--add-dir` with
    `CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD=1` also restores `CLAUDE.md`, but it follows links out of the
    repository (P39).
  - *Skills, agents, the `overdeck` server.* They load from `~/.claude` (`pan sync`), `--plugin-dir` and
    `--mcp-config`, as before. The project's own `.claude/skills`, `.claude/agents` and `.claude/rules` do not load.

  Two more layers sit behind it. `findProjectConfigPaths` (`policy-input.ts`) lists every `.claude` and `.mcp.json`
  that exists at launch under the workspace, its repositories and `allow_write` (tracked, or untracked and not
  ignored), and the policy write-denies each literal path, because the Linux sandbox ignores patterns (P37).
  `Edit(//<root>/**/.claude/**)` and `.mcp.json` rules hold the file tools for every directory of every writable root,
  paths that do not exist yet included (P38). `trustDirForLaunch` (`agent-isolation/trust.ts`) records Claude Code
  trust for the workspace (`<project>/workspaces/<name>`) and its repository root, never for a directory below it.
  Trust is inherited by the directories inside, so that decision alone stops nothing. A launch that is not isolated
  is unchanged in all of this.
- **No settings of the user in a workspace (PAN-8064).** Never copy a user's file into a workspace as it is, for any
  project: `config.yaml`, `projects.yaml`, `settings.json` and `mcp.json` can all hold keys, and so can the `env` of
  `~/.claude/settings.json`. `refreshSettingsCopies` (`workspace-manager/settings-copies.ts`) writes only into a
  workspace whose `package.json` is named `@overdeck/core`: a `config.yaml` and a `projects.yaml` that
  `overdeck-test-config.ts` builds from a list of what may go in. Add a new config section to that list only when none of
  its values can be a secret. Line 2 of each is `# sha256:<hex>` of the rest, so an unchanged one is known again.
  `sweepSettingsCopies` removes the old copies at the start of the main dashboard. It knows one by its bytes (equal to
  the user's file of today) or by its write time (0 to 2 s after `.claude/.caveman-variant`, which setup wrote just
  before). Files that git tracks and unchanged template files are the project's; in doubt a file stays and `pan doctor`
  names it. Setup must therefore refresh the copies before it writes `.caveman-variant` again.
- **Write guard.** `sync-sources/hooks/agent-isolation-guard` (installed by `pan sync`): Edit/Write/MultiEdit/
  NotebookEdit allowed only under an `allowWrite` root and no `denyWrite` root, judged by the canonical path.
  It is a Node program without a build step (PAN-8130). The launch names the Node that runs it: the first one of
  `hookNodeCandidates()` that the agent cannot change (`findGuardNode` in `agent-isolation/prerequisites.ts`), so none
  under an `allowWrite` root and none that every user can write. That rule is milder than `untrustedReason` below:
  Homebrew's folders are writable by the group `admin`, and an agent is not in it. Without such a Node the launch is
  refused, and `pan doctor` says so on every system. The guard fails closed: its first line refuses the call when Node is missing or ends with an error. The hook trims the
  path (the characters JavaScript's `String.prototype.trim` strips) and expands a leading `~` or `~/` to
  `$HOME` itself, before it resolves the path (PAN-6288) — it does not rely on Claude Code to have done
  either first.
- **Launch.** `checkIsolatedLaunch` (`agent-isolation/launch.ts`) runs every step that can refuse a launch, and
  `prepareAgentLaunchAccess` runs it before the MCP token is minted: the shared git dir, the policy, then, for a
  Linux Claude Code launch, the sandbox binaries (D-12, `agent-isolation/prerequisites.ts`). Overdeck's socat is
  used once `resolveManagedSocat()` verifies it (`ensureSocatInstalled()` runs first when it does not, PAN-6073);
  `bwrap` (and a `PATH` socat, only where the managed copy is unavailable) is the first one on `PATH` that passes
  `untrustedReason`: its real path is outside every `allowWrite` root, and it and each directory above it are
  owned by root or this user and not writable by others (a group-writable directory of this user's primary
  group is allowed, which on a shared primary group such as gid 100 also admits that group's other members; a
  root-owned sticky directory above it is allowed too). Both prepended directories, Overdeck's socat
  directory and the owner's `sandbox-bin` (which keeps only its links), must pass the same check, or the launch
  is refused, pointing at `pan install`. `finishIsolatedLaunch` then mints the token and writes the settings.
  `readAgentIsolationConfig` drops an `allow_write` entry that covers the Overdeck home or lies in its `bin` or
  `isolation` directory. The launcher (`agent-isolation/launcher-lines.ts`, and `launcher-generator.ts` right
  after the shebang) first drops from `PATH` every empty, relative, unresolvable or agent-writable entry
  (`pathFilterLines`, every command called through `builtin`). An isolated launcher never exports the workspace
  `.env`; an isolated Claude Code agent gets it in `CLAUDE_ENV_FILE`, which only sandboxed Bash sources. It then creates the masked socket dirs, exports
  `OVERDECK_AGENT_TOKEN_FILE`, `OVERDECK_DASHBOARD_SOCKET`, `OVERDECK_ISOLATED=1` and `NODE_USE_ENV_PROXY=1`,
  prepends to `PATH` the owner's `sandbox-bin` (links to the binaries taken from `PATH`) and
  `~/.overdeck/bin/isolation`, never appending; unsets `OVERDECK_INTERNAL_TOKEN`,
  registers the root, and passes `--settings "$PAN_ISO_SETTINGS"`. Skill-override settings are merged into a
  per-launch copy (Claude Code keeps one `--settings` value). Every launch site calls `prepareAgentLaunchAccess`
  (`mcp/agent-injection.ts`); runtimes that build their own launch call `runtimeLaunchIsolation`
  (`agent-isolation/runtime-launch.ts`). The review sub-role's post-exit `pan` calls run with
  `env -u OVERDECK_AGENT_TOKEN_FILE` (D-15).
- **Credential helper.** `src/lib/dashboard-client/agent-credential.ts`: `dashboardAuthHeaders` (Bearer agent
  token when isolated, else the internal-token header) and `dashboardFetch` (agent socket first; on
  `ENOENT`/`ECONNREFUSED`/`EPERM` the sandbox proxy from `HTTP_PROXY` (`sandboxProxyRoute`, an absolute-URL request
  with the proxy's credentials), else TCP; never the internal token). Inside the Claude Code sandbox the socket
  call always fails, because `socket(AF_UNIX)` is denied. Hooks run outside the sandbox and send
  their request over the socket too (`sync-sources/hooks/lib/http.ts`).
- **Agent socket.** `installAgentApiSocket` (`src/dashboard/server/agent-api-socket.ts`) serves the HTTP app on
  `<home>/agent-api/dashboard.sock`. A Unix-socket request has no peer address, so it passes the gate only with a
  credential.
- **Self routes for hooks.** `routes/self-or-internal.ts`: hook and self-report routes accept the internal token or
  an agent token for its own subject (path `:id`, or the owner of the body's `session_id`); anything else for another
  agent is 403 `not-self`. Their `tell`/`operate` rows are in `route-scopes.ts`. For an agent token, the three memory
  hook routes take the memory identity and trusted transcript path from the token alone
  (`routes/memory-hook-subject.ts`, PAN-6287), never from the body's `identity`, `agent_id` or `conversation`.
- **Forwarded verbs.** `POST /api/self/cli` (`routes/self-cli.ts`) runs a forwarded `pan` verb as a self job. The
  CLI calls `maybeForwardIsolatedVerb` (`src/cli/isolated-forward.ts`) before parsing. It never forwards a help
  request (`--help` or `-h` before any `--`, `isHelpRequest`): Commander prints the help locally, so no verb row
  lists `help` (PAN-6197). A row's `allowedTargetPositional` (the `tell` target) must pass `isolatedTargetAllowed`.
- **Plan finalize (PAN-7326).** `pan plan finalize` is forwarded for `plan` and `work`. The job has the dashboard's
  rights, so the server's 403 for a work agent's token does not apply to it; the command itself holds a work agent to
  one finalize of its own provisional spec, by the `OVERDECK_AGENT_ID` the job gets from the token (`selfJobEnv`). It
  refuses a swarm slot, whose role is also `work`. Its staged-file check runs git through `hostGitEnv`.
- **The next part of a ticket (PAN-8466).** `pan plan next-part` is forwarded for `work` only. It posts to
  `POST /api/issues/:id/next-part`, whose door accepts the work agent of that issue and no swarm slot. The server does
  everything after the answer, because the job's caller is the session that the door ends. The work agent can write the
  journal and `.overdeck/next-part.md`, so the planner's prompt takes only checked numbers, item IDs and a link from
  the journal, and names the notes file without its text.
- **Branch push (PAN-6131).** `pan task push <issue>` (`src/cli/commands/task-push.ts`, rules in
  `src/lib/work/branch-push.ts`) is a forwarded `work`/`strike` verb with no flags but `--json`, so the host
  pushes over ssh and the key never enters the sandbox. The workspace comes from the job's cwd
  (`feature-<issue>`, `-strike`, `-slot-<n>`). For each repository root it takes the git dir from the
  registered checkout (`ResolvedProjectRepo.repoPath`): its common dir, then the `worktrees/<name>` entry whose
  `gitdir` names the root and whose `commondir` leads back (both write-denied to the agent); the root's own
  `.git` file is never read. It pushes `refs/heads/<b>:refs/heads/<b>` to `origin`, only for the issue's own
  branch, never the target branch, `main` or `master`, never forced. It holds a push that would carry only
  bookkeeping paths, since that restarts the PR's CI (PAN-6114). It never passes `--set-upstream`: git writes
  `config` by renaming a lock over it, and a host rename over a file the sandbox mounts read-only detaches that
  mount, so the running agent could then write the shared `config` (probed with bubblewrap, 2026-12-18; the same
  holds for any host git that writes `config` while an isolated agent runs). `markItemsDone` falls back to
  `refs/remotes/origin/<branch>` when the branch has no upstream. The dashboard's
  `GIT_CONFIG_*` guard keeps workspace hooks from running.
- **Two ways host git runs in an agent's workspace (PAN-6860, PAN-6855).** Neither checks a file the agent can
  write and then trusts it. Do not add such a check: five of them were outrun or parsed differently from git.
  - *In the workspace* (status, diff, add, commit, fetch, push, moving to a commit): `trustedGitEnv`, or
    `gitEnvForFolder` or `hostGitEnv` (below) for a caller that knows only a folder. All use `pinnedGitEnv`
    (`src/lib/git/host-git-dir.ts`).
    `GIT_DIR` is the registered checkout's record of the worktree. `GIT_COMMON_DIR` is a folder Overdeck makes,
    `<OVERDECK_HOME>/host-git/shared/<hash>/`: links to the registered git dir's entries, and a `config` that
    restates the repository's format without `extensions.worktreeConfig` and then includes the registered `config`.
    Git reads `extensions.*` from that one file and not through the include, so it never opens the record's
    `config.worktree`, whenever an agent writes it. `core.excludesFile`, `core.sparseCheckout`,
    `core.sparseCheckoutCone` and `index.sparse` are read from that file once and given to git as `GIT_CONFIG_*`
    entries; every other setting in it is ignored. The whole exec guard is in the environment, so a `pan` command
    in a terminal runs no hooks in an agent's worktree either. Under this environment `git config --local` reads
    only the host-made file and `git worktree list` shows the host folder as the main worktree. Code that
    writes config, or lists, adds or removes worktrees, finds the registered git dir with `registeredCommonDir`.
    `git worktree remove` without `--force` runs a `git status` inside the worktree, so it takes
    `worktreeRemovalEnv` of the worktree's pinned environment, or that status would read `config.worktree`.
  - *Outside the workspace* (every merge, rebase and `merge-tree`): `withPrivateWorktree`
    (`src/lib/git/private-worktree.ts`) makes a git dir and a work tree under `<OVERDECK_HOME>/host-git/private/`,
    on the commit the workspace is at, and deletes them afterwards. It is no worktree record. The target commit is
    the `FETCH_HEAD` of a fetch run there. No submodule repository can exist in that tree, so git cannot open one
    of the agent's, and on-demand fetches stay on for a partial clone. Git picks `includeIf "gitdir:"` files by the
    git dir it runs on, so `withResolvedConfig` lists the settings once in the workspace and gives git that list, without
    `branch.*`, as `GIT_CONFIG_*` entries; SSH key, identity and signing are the workspace's. The workspace then moves to the result with
    `moveWorkspace`: `read-tree -m -u` for the files, then `update-ref` with the expected old commit, so a commit the
    agent makes meanwhile is kept and uncommitted work is never overwritten. It opens no submodule. Callers:
    `pan done`, `pan sync-main`, the server rebase, the merge train, verification's merge and clean-merge probe,
    the polyrepo door's `merge-tree`, slot merges, merged-slot cleanup, the conflict probe, UAT promotion (merge and
    push, PAN-6876). **New host code that merges an agent's branch must use it.**
  - A submodule that both sides moved is always a conflict there, also where git could have fast-forwarded it in an
    initialized submodule.
  - *Every other reader of a workspace* (PAN-6875): `hostGitEnv(dir)` (`src/lib/git/folder-git.ts`) is the default
    `env` of the git runners that know only a folder: the workspace git card and its pull, the explorer and edit
    workspaces, the planning status review, `pan lane report`, `pan hygiene`, Deft, UAT assembly and its conflict
    agent, the `pan start` branch repair, the swarm janitor, acceptance checks, the SAST and test-skip gates, stashes,
    plan commits, the review and feature-branch pushes, the time-lapse. **New host git that has only a folder passes
    `env: await hostGitEnv(dir)`.** It answers:
    - a linked worktree that a registered checkout records: the pinned environment;
    - the wrapper of a registered project with `type: polyrepo`: undefined, so plain git, as before. No checkout
      records a wrapper, and Overdeck initialises its repository before any agent starts. A worktree made from the
      wrapper (`<wrapper>/.swarm/<name>`) is pinned to the wrapper's own record of it;
    - a registered checkout itself, or a folder that belongs to no project's workspaces: undefined;
    - anything else is refused: a workspace folder of a single-repository project with no record (an agent that can
      write its record could delete it), a polyrepo member without one, a nested repository. A refusal must reach the
      caller as an error or as unknown, never as clean, empty or zero. It is a `GitRefusedError`: resolve the
      environment before a `try` whose `catch` means "no such branch" or "not tracked", or let that error through.
      `noRepository` on it marks a workspace folder that holds only plan files so far, where there is nothing to read.
      A page that shows more than git answers the rest: `GET /api/workspaces/:issueId` sends `salvageableStashes: null`
      (unknown) for a refusal, and the stash routes keep the error (PAN-6895).
  - Some commands get a wrong answer from a pinned environment and run no command a config names, so they stay plain:
    `rev-parse --git-dir`, `--git-common-dir` and `--git-path` (the sandbox's deny list, the exclude files, the
    task-state lock), `config --local` and `config --worktree`, and `rev-parse --show-toplevel` where the question is
    which checkout a folder belongs to.
  - *`git worktree` commands* (`src/lib/git/worktree-admin.ts`, PAN-6875) run with plain git in the registered git dir
    (`worktreeAdminDir`). `git worktree add` run in an agent's worktree copies that worktree's `config.worktree` into
    the new record and checks the files out with it, so a filter named there ran on the host for every worker, item
    and slot worktree. `addWorktreeFrom` carries over only the excludes file and the sparse checkout, and ignores an
    inherited `GIT_DIR` while it writes them (PAN-6895).
    `cleanRemovalEnv(path)` is the environment for a removal without `--force`.
  - Workspace creation finds the hooks folder of the worktree it has just made with plain git: no agent has written
    its settings yet, and `pan workspace add-repo --new` registers the repository only afterwards. A resumed setup
    uses the pinned lookup.
  - The rebase guard goes into the repository's hooks folder, never into one the worktree's own config names
    (`installPreRebaseHook`); Deft passes the folder it has just configured.
  - Refs still follow the record's `commondir` in git 2.43.0, and Codex can write that file. This runs no command
    and gives an agent nothing new: it can write the shared `refs/`, and a symlink there redirects a ref write in
    the same way.
- **`pan done` update and push (PAN-6692).** `updateBranches` and `pushBranches` (`src/lib/rebase-helper.ts`) resolve each
  repository's git dir with the same `trustedGitDir`, so a replaced `.git` file is never read. They read the
  workspace's HEAD and rebase state there and run the fetch, merge, conflict resolution and push in a private tree
  (above). The update moves the workspace to its result, and the push sends only that commit (PAN-7390). The `.git` file is mounted read-only, but in a
  polyrepo workspace the agent can rename its repository directory and create a new `.git` beside the moved mount
  (probed with bubblewrap, 2026-12-18). A workspace repository that is not a worktree of the registered checkout is
  refused before any git runs.
- **`pan sync-main` and the rest of `pan done` (PAN-6702).** `trustedGitEnv` (`src/lib/git/trusted-git-env.ts`)
  returns `process.env` plus `GIT_DIR` (from `trustedGitDir`), `GIT_WORK_TREE` and the `GIT_CONFIG_*` guard;
  `workspaceRootGitEnv` and `resolveTrustedWorkspaceRepoRoots` find the registered checkout per
  repository root and throw, naming the root, when the project is not registered or the root is not a worktree
  of it (no fallback to discovery). `syncMainAcrossWorkspaceRepos` resolves it per root and every git process
  on the sync path takes it: `runSyncGitCommand`'s `env`, `probeGitOperationHeads`, `ensureSyncGitQuiescent`,
  `cleanupStaleLocks` (`gitDir`; a linked worktree's own git dir is skipped, as before), the mount-point exclude
  lookup (`readExcludeBlock`), and `withDeftInstallLifted`. Given an env, the lift writes no config: it
  overrides `core.hooksPath` through one `GIT_CONFIG_*` entry (the value the repository has without its
  worktree config) and hands that env to the operation. `pan done` resolves the roots once, refuses before any
  git runs (`--force` does not skip it), and passes them to `runPreflightChecks` (status and the test-gate
  and contract-gate diffs, per root), `commitPendingIssueArtifacts`/`recordTestWaiver` (`gitEnvForWorkspaceDir`)
  and `openOrUpdatePullRequests` (git, and `gh`/`glab` through `CreateReviewArtifactInput.env`). No git runs at
  a polyrepo workspace's wrapper: the sandbox write-denies `<workspace>/.git` only when it existed at launch
  (`findRepoRoots`, `policy-input.ts`), and a workspace created before PAN-6735 got its wrapper `git init` only
  at planning completion, so the agent may have created that `.git`. A wrapper plan home is left uncommitted
  (`pan done` neither updates nor pushes the wrapper), and any other plan home inside the workspace that is no
  root is refused.
- **Nested repositories (PAN-6747).** `GIT_DIR` does not reach a repository nested in a workspace repository:
  when the index holds a gitlink whose path has a `.git`, git enters it with that `.git`, whose config the agent
  writes, and runs its `filter.<x>.clean` (`git status`, `git diff`, `git add -A`) or `remote.<x>.uploadpack`
  (`git fetch`, which recurses when a fetched commit moves the pointer). Probed with git 2.43.0:
  - `SUBMODULE_GUARD_ENTRIES` (`diff.ignoreSubmodules=dirty`, `submodule.recurse=false`), part of the git guard and
    added by `trustedGitEnv` to every environment it returns, keep status, diff and fetch out. The value is
    `dirty`, not `all`, because `all` also hides a committed pointer change from every `git diff A B` and
    `git log`, so a reviewer would not see it.
  - Two things get past it: `git add -A`, `git diff-files`, `git diff-index` (without `--cached`) and
    `git describe --dirty` ignore the entry, and `ignore = none` in the agent's `.gitmodules` outranks it. So
    `trustedGitEnv` also calls `assertNoUntrustedNestedRepository` (`src/lib/git/nested-repositories.ts`), which
    refuses a repository holding a nested one at a path that is no submodule in the registered checkout's index.
    The index decides, not a `.git` on disk: a monorepo workspace lies inside the registered checkout, so the
    agent could create one there. A nested repository at a registered submodule's path is allowed, unless
    `.gitmodules` (worktree, index or HEAD) sets `ignore` to anything but `all` or `dirty`. `pan sync-main`, `pan done` (its update too), the merge
    door, verification and the review context all take their environment from `trustedGitEnv`, so all refuse.
  - The `pan sync-main` pre-sync commit leaves nested repositories out of `git add -A` (`preSyncPathspec`). **A
    moved submodule pointer is therefore no longer picked up by the pre-sync commit**; the agent commits it. The
    sync continues with the pointer uncommitted, and `pan done` reports it as an uncommitted change. An untracked
    nested repository stays untracked.
  - Other host `git add -A` (PAN-6845). `git add` enters a nested repository with `-A` and with `-u`, and no
    setting stops it, so each caller passes the pathspec from `nestedRepositoryExcludes`, listed from the index
    that the `git add` writes: conversation snapshots (`checkpoint-manager.ts`, both passes), vault WIP capture
    (`wip-capture.ts`) and edit workspaces (`edit-workspace-git.ts`). The paths are relative to the folder git
    runs in, because a conversation's folder can lie below the top of its repository. A nested repository
    whose path is not UTF-8 cannot be named in a pathspec, so the caller takes no snapshot or commit. So these callers
    never stage a moved submodule pointer, an untracked nested repository, or one that replaced a tracked file. A
    pointer someone staged on purpose stays staged, so a vault capture and an edit workspace's PR carry it; git does
    not enter the submodule for that. `pan lane reap`
    runs git in the lane through `trustedGitEnv` and refuses to park a lane that holds a nested repository: a
    patch cannot hold its work, and `git worktree remove` would refuse it after the tree was already reset. One
    that `.gitignore` covers does not refuse a reap: it is deleted with the lane, like every ignored file.
  - Which of these callers find the git dir from the registered checkout: only the lane reap, which knows it
    (`LaneConfig.projectPath`). The other three know a folder, not a project, and use the folder's own `.git`.
    The sandbox write-denies that `.git` when it exists at launch (`findRepoRoots`).
  - Promisor fetches (PAN-6847, PAN-6855). A merge, rebase, cherry-pick or `merge-tree` in which both sides moved a
    submodule pointer opens the submodule's repository (at its path, else `<git dir>/modules/<name>`), and when its
    config marks it as a partial clone, git fetches the missing commits with the `remote.<x>.uploadpack` command
    named there. None of them runs in a workspace any more (above), so the submodule is a conflict, which the agent
    resolves. `trustedGitEnv` also sets `GIT_NO_LAZY_FETCH=1`, except when the registered checkout is itself a
    partial clone (`isPartialClone`, read from the checkout's own config): there an ordinary diff needs the fetches.
    The dashboard's own git guard does not set the variable, because every project's git inherits that guard. Git
    supports it from 2.39.4, 2.43.4, 2.44.1 and 2.45.0, and distributions backport it (Ubuntu's 2.43.0 has it).
  - Reads and merges that had only the guard entries (PAN-6850). `ignore = none` in the agent's `.gitmodules`
    outranks `diff.ignoreSubmodules`, and with it `git status`, `git diff` against the work tree, `git diff-index`,
    and the change summary `git switch` and `git checkout` print all run the nested filter (probed with git 2.43.0).
    Host reads of an agent's folder therefore pass `--ignore-submodules=dirty` on the command line, which nothing
    outranks: lane facts and reports, conversation changes and diffs, workspace status, the review dirty check, the
    reapers, the vault's folder state. The explorer's `runGit` adds it to every `status` and `diff`. **New host git
    that compares an agent's work tree must pass it or run through `trustedGitEnv`.** Swarm slot merges
    (`slot-merge.ts`, `deacon-swarm-gc.ts`), the conflict probe (`conflict-gate.ts`), review artifact creation, the
    remote agent handback and the `pan workspace migrate` checkpoint run through `trustedGitEnv`. A refused
    environment merges nothing, probes as `unknown`, and fails the migration before it commits.
  - Callers that know only a folder (PAN-6850). The sandbox write-denies the `.git` of the workspace and of its
    direct children, and only one that exists at launch; denying a missing one breaks git in the sandbox (P30). So
    an agent can rewrite `<workspace>/.swarm/worker-N/.git`, and one started in a subfolder (`pan worker run --cwd`)
    can make a repository there. Conversation and turn snapshots (capture, list, prune, restore), vault captures,
    conversation changes and diffs, the compare view, workspace status, an agent's file list, the handoff context,
    lane facts, the review dirty check, strike, handoff and closed-issue cleanup, and the impact engine take their
    environment from `gitEnvForFolder` (`src/lib/git/folder-git.ts`). It never reads the folder's `.git`:
    it finds the worktree in the records of the registered checkouts (`<git dir>/worktrees/<name>/gitdir`) and pins
    git to that record (`pinnedGitEnv`, above). A folder that a second record names is refused, because a sandbox may
    let an agent add a record (Claude Code protects `worktrees/`, P29; Codex leaves its own record writable).
    **Do not replace this with a check of the
    pointer file.** Such checks read some `.git` differently from git: a trailing space, a bare repository in the
    folder itself, `link/..`, a byte that is not UTF-8.
    - A folder inside a workspace or a linked worktree that no record covers is refused: a repository nested in the
      worktree (any `.git` entry, or a folder that is itself a git dir), and a polyrepo wrapper. So is every folder
      while `projects.yaml` cannot be read.
    - Outside every agent's folder (a project nobody registered, a clone inside a primary checkout) there is no
      record, and git finds the repository itself.
    - File-only reads (`git-dir-fs.ts`: HEAD and ref stamps for caches) still parse the folder's `.git`. They run no
      git, so a rewritten pointer can make a cache stale but runs no command.
  - `pan lane reap` refuses a lane that holds a repository made inside a tracked directory
    (`trackedDirectoryRepositories`): git lists it nowhere, so the lane looked clean and its commits were deleted.
  - Residual: the checks run before the git command they protect. An agent that commits a gitlink with an
    `ignore = none` setting after the environment is resolved can still reach a later `git status` that passes no
    explicit `--ignore-submodules`, one created after an exclude list is made can still be entered by the `git add`
    that uses it.
- **Merge door, approve route, server rebase and merge train (PAN-6735).** The polyrepo merge door resolves each
  member's `workspaceRootGitEnv` before it runs any git in that member, refuses the merge when one cannot be
  resolved, and runs the member's git (with `DOOR_GIT_ENV` on top) and its `gh`/`glab` readiness, merge and
  cleanup calls with it (`MergeReviewArtifactInput.env`, `PolyrepoMember.env`, `GitLabMrTarget.env`). The
  monorepo path resolves the workspace's environment once (`workspaceGitEnvFor`) and passes it to the PR lookup
  (`ensurePRExists`), the start checks, `isBranchAlreadyRebased`, `rebaseWithAgentFallback`, the `.planning/`
  strip, and the forge merge and comments. `rebaseFeatureBranch` takes `gitEnvFor`: it resolves the workspace's
  environment before the Deft lift, and the rebase runs in a private tree (PAN-6855). The
  approve route and the merge train (`TrainIo.gitEnvFor`) resolve it the same way, so a polyrepo wrapper, which
  is no worktree of the registered checkout, is refused there. The forge-merge route runs `gh`/`glab` in the
  registered checkout. A polyrepo wrapper is git-initialised when the workspace is created
  (`initPolyrepoWorkspaceGitAsync`), before any launch, so the sandbox write-denies its whole git dir; a failed
  init fails the creation. Planning completion (`resolvePlanningWorkspaceGit`, `planning-workspace-git.ts`)
  runs git at a workspace that is a repository root through its trusted environment, at a polyrepo wrapper only
  when every member present resolves to a worktree of its registered checkout (a repository with no member
  checkout runs no git and is allowed; PAN-6788), and refuses any other `.git`, such as one
  an isolated planning agent made in a pre-worktree metadata directory; the plan-artifact commit and the branch
  push (`pushFeatureBranch`'s `env`) use the same environment. A wrapper `.git` in a workspace created before
  this change may still be the agent's.
- **Workspace observers (PAN-6772).** The paths that read a workspace run git through the same trusted git dir.
  `buildReviewContext` (`review-context.ts`) resolves `resolveTrustedWorkspaceRepoRoots` before any git runs, so a
  refused root fails the manifest (reviewers block on it), and passes each root's env to the head, branch,
  merge-base and diff reads and to `scanStubUi`. `snapshotWorkspaceHeads` (`git-utils.ts`) reads each root's
  HEAD with `workspaceRootGitEnv` and returns no snapshot when a root is refused, like a degraded resolution.
  `checkWorkspaceUncommittedWork` settles every checkout's env with `registeredWorktreeGitEnv` (a worktree of any
  repository the project registers, which covers `.swarm` worktrees) before any git runs, passes it to `git
  status`, `findUnheldCommitWork` and the ignored-file listings, and answers `clean: false` for a checkout that
  is none, so the reaper keeps the folder; a polyrepo wrapper there runs plain git only after every member
  checkout it finds has resolved (a wrapper with no member checkouts left runs plain git, unlike planning, which
  refuses it; only a wrapper from before PAN-6735 can be the agent's). Verification does the same: `syncWorkspaceRootsToPrHead`
  (fetch, status, fast-forward or reset), `readPrHeadIdentity`, `skipCleanTargetMerge` (the trial merge, PAN-6113),
  `syncSingleRepo` (the merge of the target) and `workspaceChangesetHasContent` take each root's `workspaceRootGitEnv`, and a refused root fails the
  `sync-target-branch` check; the head classification (`classifyWorkspaceVerificationHead`, `readVerifiedHead`)
  runs on trusted roots. Reads at the workspace path itself (`readWorkspaceHeadShort`, the check run's HEAD)
  and the start gate's `git status` and `git diff HEAD --stat` (`spawn-issue.ts`) use `workspacePathGitEnv`:
  the registered git dir for a repository root, plain git at a polyrepo wrapper whose present members all
  resolve (an absent member is allowed), and
  a refusal otherwise, which skips the start gate's wrapper `.gitignore` heal, its `.claude/` exclude write
  and its dirty check (`start-gate-git.ts`). The exclude write itself still runs plain git at a monorepo root,
  whose `.git` the sandbox write-denies. The swarm slot checks (`defaultIsSlotWorktreeClean`, `defaultGetSlotBranchAheadCount`,
  `defaultIsSlotBranchPushed`) use `workspaceRootGitEnv` per root, and a slot path that is no `<workspace>-slot-<n>`
  reads not clean. `archiveBlockedSwarmSlot` refuses a slot (`SlotArchiveRefusedError`) before any fetch, push or
  rename when a member has no base repository, is no worktree of its registered checkout, or has a `.git` that is
  no regular file naming the admin the registered checkout records. It runs fetch, push, branch and switch with
  `workspaceRootGitEnv` per root. After the rename it writes that admin's `gitdir` itself instead of running
  `git worktree repair <path>`, which follows the moved root's `.git` and could rewrite another repository's
  admin (PAN-6788). The swarm reports a refusal as a needs-you action and keeps the slot's assignment.
  `DiscoverArtifactInput.env` carries the env to `gh`/`glab` in
  `discoverArtifact` and `findMergedArtifact`; the sast gate's PR lookup passes it. Residual: a wrapper `.git`
  in a workspace created before PAN-6735 may still be the agent's. The review context's CodeRabbit lookup (`gh
  repo view`) and the UAT context diff (`workspace-data.ts`) still run at the workspace path. The verification
  gate's own commands (the quality gates, including git a `{{CHANGED_BASE}}` gate runs, and the sast gate's git)
  run agent-edited files on the host anyway (epic [#6004](https://github.com/eltmon/overdeck/issues/6004)).
- **Host git never replaces a repository's config (PAN-6734).** Git writes `config` and `config.worktree` by
  renaming `config.lock` over them, and the shared `config` is one file for every worktree, so a host write from
  any worktree detached the running sandbox's read-only mount of it. `editGitConfig`
  (`src/lib/git/config-in-place.ts`) is the one writer: it takes git's own `config.lock` (`O_EXCL`, bounded
  retry), applies the edits to a private copy with `git config --file`, and writes the result into the original
  file (same inode) padded with newlines to the old length, then truncates. It writes nothing when the bytes are
  unchanged, and a `--worktree` edit that sets a value turns `extensions.worktreeConfig` on the same way. Bot
  workspace setup (`configureWorkspaceForBot`: identity, HTTPS origin, credential helper in one write), the
  feature-branch upstream repair, Deft install/lift/uninstall and the worktree exclude file use it.
  `deleteLocalBranch` (`src/lib/git/branch-delete.ts`) replaces `git branch -d/-D`, which rewrites `config` on
  every call: it refuses a branch checked out in a worktree (and, without `force`, one not merged into its
  upstream or HEAD), runs `git update-ref -d refs/heads/<b> <sha>`, and removes a `branch.<b>` section in place.
  `renameLocalBranch` does the same for `git branch -m`. Every branch-creating `git worktree add -b/-B`,
  `checkout -b`, `switch -c` and `git branch <name> <start>` passes `--no-track` (a tracking start point, or a
  `worktree add <path> <b>` for a branch found only on `origin`, writes `branch.<b>.*`); `worktree add <path>
  <b>` without it is used only after a `refs/heads/<b>` check, because git rejects `--no-track` for an
  existing branch and sets no upstream for one. Host pushes never pass `-u`/`--set-upstream`; an upstream that
  is needed is set through `editGitConfig`. A lane's `sparse-checkout set` turns `extensions.worktreeConfig` on
  in place first, so git writes only the new lane's own `config.worktree`, before its agent starts. The
  writer edits its private copy under `<OVERDECK_HOME>/git-config-scratch`, never `/tmp`, which an isolated
  agent can write. `npm run lint:git-config-writes` (`scripts/guard-git-config-writes.mjs`) refuses these forms
  in `src/`; a line that is not git on a project repository (a remote Fly shell, a private clone, message text,
  a checked existing branch) carries `git-config-write-ok: <reason>`.
- **Review verdict artifact lookup (PAN-6782).** `pan admin specialists done`, a forwarded `review`/`test` verb,
  finds the issue's PR or MR with `discoverArtifact` and posts a test or UAT comment with `commentOnArtifact`.
  `resolveReviewArtifactTargets` (`src/lib/cloister/review-artifact-targets.ts`) gives a single-repo target, whose
  `cwd` is the issue workspace, the workspace's `trustedGitEnv` from the project's registered checkout
  (`ReviewArtifactTarget.env`). `gh`/`glab` and the `git remote get-url origin` read (a project that configures no
  forge) run with it, so a decoy `.git` cannot choose the forge or the repository. An issue with no registered
  project, or a workspace that is no worktree of the registered checkout, is refused (exit 1). A polyrepo member's
  `cwd` is the registered checkout itself and needs no env. The close-out merge check (`verify-merged.ts`) runs
  its git and `gh`/`glab` only in the registered checkout (`ResolvedProjectRepo.repoPath`, or the project path),
  never in a workspace.
- **Token fence.** `isolatedAgentFence` (`src/dashboard/server/isolated-agent-fence.ts`) runs beside
  `linkActorFence` in the remote request gate and the `/ws/terminal` upgrade. While isolation is on, an
  isolated-role token (or an agent token with no role) is refused on `/ws/terminal` and `/ws/forward`, on
  conversation creates (`/api/conversations`, `/api/fleet/conversations`, `/api/machines/work/conversations`), on
  operator-wide writes (order books, shared skills, recovery holds, self-update, UI open), and on any write to a
  conversation or message to an agent that `isolatedTargetAllowed` refuses (403 `isolated-fenced`). Allowed
  targets: self, the parent (a worker's `parentId`, a lane's launching conversation), the agents and lanes the
  caller started, and agents of the caller's issue. `/api/self/handoff` pins `--role` and `--issue` for an
  isolated caller as the forwarded row does; `/api/self/memory/facts` refuses the user and machine stores.
  The bare and fleet start routes (`POST /api/workers`, `/api/lanes`, `/api/fleet/*`, `/api/machines/work/*`) are
  fenced; `isolatedLaunchRefusal` refuses a self worker or lane body that sets `machine`, `needs` (a lane also
  `at`, `project`) or a `harness` (directly, or through a `model`'s provider default) without an `os-sandbox`
  class, and the forwarded `pan spawn --model` is a `sandboxedModel` flag. `pan spawn` itself refuses while isolation
  is on (#4511): its pane has no `state.json`, so the token sweep would revoke its token and the fence could not
  resolve its issue. `isolatedTargetFor` returns the
  canonical target id, which the forwarded `tell` runs with. A message the fence lets through is still delivered as
  the caller, not as the operator (PAN-6286; [TERMINAL-BACKENDS.md](TERMINAL-BACKENDS.md#the-prompt-guard-fr-17)),
  so the prompt guard's worker-pane rule applies to both doors. `src/dashboard/server/__tests__/isolated-agent-fence.test.ts`
  classifies every non-GET `operate`/`tell` row (`fenced`, `target` or `handler`); a new row fails it until classified.
  `GET /api/issues/:id/members` (PAN-6944) passes only for the caller's own issue, and every other method on that
  path is fenced: an isolated agent never attaches or detaches member projects. An issue that spans registered
  projects also refuses to launch any agent with isolation on, so the sandbox write paths never widen to a member.
  `PATCH /api/conversations/:name/issue` (PAN-6985) is fenced for every target, the caller itself included, and its
  handler refuses an isolated agent token even with isolation off, because a conversation linked to an issue may
  reach that issue's agents. The link fence refuses it for a linked machine's agent actor.
- **Git guard.** `applyGitRepoExecGuard` (`src/lib/git-repo-exec-guard.ts`), applied by the side-effect module
  `src/dashboard/server/path-env.ts` (the first import of `main.ts`), adds
  `core.hooksPath=/dev/null`, `core.fsmonitor=false`, `diff.ignoreSubmodules=dirty` and `submodule.recurse=false`
  through `GIT_CONFIG_COUNT`, so git the dashboard and its children run never executes a workspace's hooks
  (`core.hooksPath` may be relative to the worktree) or fsmonitor command, and does not enter a nested repository
  to read its status or fetch it (PAN-6747, limits under "Nested repositories" above). An environment inherited
  from an older dashboard, which holds the marker with fewer entries, is completed.
  `buildPaneServerEnv` (`child-env.ts`) drops it for the tmux server, which panes inherit, and
  the Codex app server's spawn drops it too.
- **Peer rule.** `src/dashboard/server/isolated-peer.ts`: for an uncredentialed request from loopback or any of this
  machine's own addresses, the dashboard finds the connection's inode in `/proc/net/tcp{,6}` and checks whether a
  process in a live root's tree holds it
  (D-10). Marked connections are not trusted local callers. A failed lookup (neither table readable, or any
  thrown error) marks the connection as isolated and logs a warning. Separately, `localPeerKind` answers null for
  any request that carries an agent token, so such a request is judged by its token whatever its peer. Roots: `<home>/isolation/roots/<agentId>.json`, read by
  `readLiveRoots` (`agent-isolation/roots.ts`), which deletes stale entries. `POST /api/agents/:id/lifecycle` with
  `x-overdeck-pty-token` is exempt (`ISOLATED_PEER_SELF_AUTH_ROUTES`). The rule runs only while
  `agents.isolation.enabled` is on (PAN-6136 D-1): with the switch off, `resolveIsolatedLoopbackPeer` reads no
  roots and no `/proc` and marks nothing, so isolated agents that are still running are trusted local callers
  again. `GET /api/health`, `GET /api/environment` and `POST /api/webhooks/github` skip the rule
  (`PEER_RULE_FREE_SURFACES`, matched on the gate's cased path), and no verdict is recorded on their socket; the
  session mint, its `OPTIONS` and the pairing exchange never skip it, and the workspace wake host judges every
  path. One coalesced scan (`scanIsolatedSockets`, at most one running and one queued) collects the socket
  inodes every live tree holds and answers every connection that asks while it is scheduled. Its fd reads are
  bounded to `PROC_SCAN_CONCURRENCY` (2) in flight, so the libuv pool keeps free threads. No verdict is reused for
  a connection that arrived after the scan started, so every negative verdict comes from a scan newer than the
  connection; a failed scan marks its connections isolated and is never reused.
- **Traefik.** While isolation is on, `localPeerKind` never answers `traefik` (D-11); the mint answers 401
  `isolation-sign-in`.
- **Codex.** `codexLaunchPermissions` (`agent-isolation/codex.ts`) clamps `full-access` to `workspace` for isolated
  launches. `codexBranchPushSandbox` (PAN-5567) gives a `work` agent in `workspace-write` network access and, as
  writable roots, its linked worktree's git dir plus the common dir's `objects`, `refs` and `logs`, so it commits and
  pushes without an approval request. Codex cannot deny a path inside a writable root, so unlike D-8 that worktree
  dir's `config.worktree`, `commondir` and `gitdir` are writable. The app-server host reads the managed
  `config.toml` back (`codex/thread-permissions.ts`) and sends `approvalPolicy`, `sandbox` and `approvalsReviewer`
  on every thread start, resume and fork, because `thread/resume` otherwise keeps the thread's stored settings.
  In `workspace-write`, `workerMayCommit` checks the Git guard mode at launch and `readOnly: false` in
  `worker.json` on resume. Missing or unreadable facts grant no extra roots. For writable workers,
  `codexWorkerCommitSandbox` grants the same Git directories only for linked worktrees, with no network
  access. It stops at the nearest repository and also checks child repositories in a polyrepo.
  A standalone repository would require making all of `.git` writable, including `hooks/` and `config`,
  so it gets no grant. With isolation off, Full access (`danger-full-access`) removes these sandbox
  limits even for `--read-only` workers. The PATH guard still applies.
- **Gate admission.** Admission records carry `pidNs`; a record from another PID namespace is alive until
  `staleMs` (`cloister/quality-gate-admission-pidns.ts`).
- **Doctor.** `checkAgentIsolation` (`src/cli/commands/doctor-agent-isolation.ts`) and the `agentIsolation`
  harness capability (`os-sandbox`, `write-sandbox`, `harness-default`, `none`). On Linux with Claude Code it also
  warns per registered project whose origin no sandboxed credential helper can push to
  (`judgePushCredential`, `agent-isolation/push-credential.ts`).
- **Sandbox mount points (PAN-6162).** For a write-denied path that does not exist, bubblewrap makes a 0-byte
  0444 mount-point file on the host for as long as a sandboxed command runs (Linux only). `pan done` and `pan
  sync-main` are forwarded verbs: they run git on the host while that sandbox command is still open, so git
  would report the placeholders as untracked and `git add -A` would commit them. `CLAUDE_SANDBOX_MANDATORY_DENY_NAMES`
  (`agent-isolation/mount-point-exclude.ts`, verified on Claude Code 2.1.346) lists the 11 root names Claude
  Code always denies (`.bashrc`, `.gitconfig`, `.vscode`, …) whatever Overdeck's own policy denies.
  `finishIsolatedLaunch` calls `ensureSandboxMountPointExclude` for every Claude Code launch: it computes, with
  `sandboxMountPointPatterns`, the first missing path component of each mandatory name and each `denyWrite`
  entry, and writes those as the worktree's (or, with no linked worktree, `info/exclude`'s) `isolation` exclude
  block — only for paths missing at launch. There is no exit hook, so `clearSandboxMountPointExclude` removes
  the block instead at the next launch in that workspace that is not an isolated Claude Code launch, unless a
  live isolation root (`roots.ts`) still runs there; it runs from `prepareAgentIsolation` and
  `prepareAgentLaunchAccess` when the launch is not isolated, and from `finishIsolatedLaunch`'s non-Claude-Code
  branch. The shape filter `sandboxMountPointPaths` (`agent-isolation/mount-point-shape.ts`) backs this up for
  `pan done`'s uncommitted-changes check and the `pan sync-main` pre-sync commit: it matches an untracked path
  only when its first segment starts with `.` or its last one is `.claude` or `.mcp.json` (PAN-6284), it is a 0-byte
  regular file with no write bit, and the repository has an `isolation` block — by shape, not by name, so a newer
  Claude Code deny name is still caught.
  There are no negated (`!`) patterns: a block only ever hides paths Overdeck itself computed as missing.
  Residuals: between the last isolated agent's exit and the next launch in that workspace, the block still
  hides paths that were missing at the isolated launch, so manual work there in that window sees them
  `git add`-ignored (H-2; ends when the workspace is deleted after merge); an isolated agent that deliberately
  creates an empty, read-only dotfile would also be hidden and left unstaged (H-6).

## What the `gh` shim refuses, and what it cannot (PAN-6861)

Agent panes and the Flywheel refuse writes of the operator grant labels (`GRANT_LABEL_DENY_SH`); agent panes of every
role except `ship` also refuse merges, releases and deletes (`GH_DESTRUCTIVE_DENY_SH`). Both read the command from
`_overdeck_gh_cmd` and `_overdeck_gh_sub` (`GH_SUBCOMMAND_SH` in `src/lib/launcher-gh-shim-limits.ts`), never from `$1`
and `$2`. No `case` may stand inline in a `$( )`, because Bash 3.2 on macOS cannot run it
([agent-fleets/fixgh.md](agent-fleets/fixgh.md)). The parser follows `gh`: before the subcommand, any `--flag` or `-f` without `=` takes the next word, so
`gh -R o/r pr merge 5` and `gh -t x pr merge 5` are both `pr merge`. A new deny must use those two variables too.

| Same action by another route | What the shim does |
| --- | --- |
| Flags before, between or after the command words; `--flag value` and `--flag=value`; empty words | Parsed as `gh` parses them. |
| Repeated, comma-separated or quoted labels; `-l`, `-lreleased`, `-fl released`; `pr new` and `issue new` | Refused like `--add-label released`. |
| `gh label edit` or `gh label delete` on a grant label, or a rename to one | Refused: it changes the label on every issue. |
| `gh issue create --recover` and `gh pr create --recover` | Refused: the file can carry labels. |
| An alias from `gh alias set`, nested (`pr mg`) and `--shell` aliases too | Refused; the agent runs the command itself. `gh co`, as `gh` ships it, still works. |
| `gh api` REST: label endpoints, `pulls/<n>/merge`, `merges`, `releases`, any DELETE | Refused when the effective method is not GET. A file sent to an issue or label endpoint is read for grant labels. |
| `gh api` PUT or DELETE on `issues/<n>/labels`, or PATCH of an issue with `labels` | Refused for every label: it replaces the whole list, so it can drop a grant label without naming it. |
| `gh api graphql`: `mergePullRequest`, `enablePullRequestAutoMerge`, `enqueuePullRequest`, `mergeBranch` | Refused, inline or in a query or body file. |
| `gh api graphql` label writes (`addLabelsToLabelable`, `labelIds`, …) | Refused for every label, because GraphQL names labels by id. Use `gh issue edit --add-label`. |
| A body the shim cannot read (stdin, a pipe) sent to GraphQL, an issue or a label endpoint | Refused. Use fields, or `--input` with a regular file. |

**Routes the shim cannot close.** It is a `PATH` shim that stops accidents, not a boundary:

- `gh` by absolute path (`/usr/bin/gh`), or a changed `PATH`. The shim never runs.
- Any other client with the same credentials: `curl` with `gh auth token`, or a script that calls the API.
- A `gh` extension. It is a program of its own; only its calls to `gh` through `PATH` pass the shim.
- Text the shim would have to decode: a percent-encoded REST path (`pulls/5/%6derge`) or an escaped JSON string
  (`"\u0072eleased"`).
- Labels picked in an interactive `gh` prompt, or in the browser with `--web`.
- Writing the default branch with `gh api` on `git/refs` or `contents`, or a workflow that merges. These are not merges
  to the shim.

GitHub branch protection holds for every client (`pan doctor` reports it). Nothing equivalent protects a grant label:
an agent's `gh` runs with the operator's login, so GitHub records the operator as the one who set it.

## What a reviewer and a tester cannot read with `gh` (PAN-7309, PAN-7342)

On a public repository anyone can write a comment, and the verdicts of a reviewer and a tester decide what merges. So
the shim of an agent with the role `review` or `test`, or with a reviewer's session name or the session name
`agent-<issue>-test`, refuses reads that return such text (`src/lib/launcher-gh-review-reads.ts`) and names
`pan review discussion <number>`. The dashboard serves that command (`GET /api/github/discussions/:owner/:repo/:number`,
`src/lib/cloister/github-discussion.ts`) with the text of trusted accounts only, matched by login and account type:

- Overdeck's own identities, which are the operator's account and the GitHub App's bot;
- on a pull request that is not from a fork, the account that opened it;
- CodeRabbit, for its reviews and review threads only.

It says how many texts it left out. The title and text of an issue from any other account are left out too, also when
the operator is its assignee, because its author can still edit it. The agent then judges by the plan's acceptance criteria.

| Refused for a reviewer or a tester | Passes |
| --- | --- |
| `gh pr view --comments`; `--json` with `comments`, `reviews` or `latestReviews` (also `gh pr ls` and `gh issue ls`) | other `--json` fields, `gh pr checks`, `gh pr diff` |
| `gh issue view` and `gh pr view` without `--json`; `gh issue` (also `gh issue ls`) and `gh search` with `--json body` | `gh issue view <n> --json state,labels` |
| `gh api` GET on comments, reviews, timelines, discussions, issues and event lists | pull requests, commits, checks, runs, files, an issue's labels and events |
| `gh api graphql` with a `body…` field, or from a file it cannot read | queries without a `body…` field, mutations |
| `gh status`, `gh project item-list` | |
| `gh discussion view`, `list` and `ls` | `gh discussion create`, `comment` and `edit`, and `--help` |

- **On stdout.** The refusal is printed there too and exits 1. Reviewers send stderr to `/dev/null`, and an empty
  answer would read as "there are no comments".
- **Overdeck's own calls pass** (`OVERDECK_GH_METERED=1`), because `pan admin specialists done review` runs in the
  reviewer's shell and reads the pull request's comments.
- **Registered projects only.** The route answers 403 for any other repository, whoever asks: the opener of a pull
  request is trusted only because the repository is the operator's.
- **What stays open.** The routes listed above that no shim can close (`/usr/bin/gh`, `curl`). The `browser_*` tools,
  which can open a pull request's page. Titles, in lists and with `gh issue view <n> --json title`, also those
  `pan review discussion` leaves out. The text of a pull request itself (`--json body`), which a stranger can write in a
  pull request from a fork. GitLab: its `glab` has no shim.

## The `gh` shim's polling limits (PAN-6698)

Every managed session on this machine, isolated or not, runs `gh` through a shim in its guard directory
(`buildGhShimLines` in `src/lib/launcher-git-guard.ts`; the rules are in `src/lib/launcher-gh-shim-limits.ts`).
A launcher gets the agent shims from its agent id, so `overdeckEnv` is required in `generateLauncherScript`: a caller
passes `agentId`, or `noAgentShims` with the reason it has none (`src/lib/launcher-identity.ts`, PAN-6869). Remote (Fly)
agents run without the shims, because the guard directory is a path on the spawning host.
`gitGuardMode` is required there too (PAN-6872). `spawnRun` states the mode of a first launch; every relaunch path
asks `relaunchGitGuardMode` (`src/lib/agents/worker/git-guard-mode.ts`), which reads `readOnly` from `worker.json` and
answers `read-only` for a worker whose facts it cannot read.
The launcher puts the guard directory first on `PATH` after its last `PATH` change (`guardFirstPathLines`, PAN-6874),
ahead of the harness binary's directory and the sandbox binaries. A new line that changes `PATH` goes before that call.
After the grant-label and destructive refusals, and before the ledger line, it refuses two kinds of polling with
exit 1. A refused call never reaches GitHub and is not counted.

| Refused | Message |
| --- | --- |
| `gh run watch`, `gh pr checks --watch` | `Overdeck: gh run watch polls GitHub every few seconds and is refused. Use: pan pr wait <pr> --until checks   (or: pan ci wait <branch> --commit <sha>). It waits on webhooks without polling.` |
| The same read-only call within 30 seconds | `Overdeck: the same gh read ran less than 30 s ago. To wait for a PR, run: pan pr wait <pr> --until checks\|review\|merged\|mergeable. For CI: pan ci wait <branch> --commit <sha>.` |

- **Which reads.** `gh pr view`, `pr checks`, `pr list`, `pr status`, `run list`, `run view` without `--log` or
  `--log-failed`, a `gh api` call whose effective method is GET and whose path does not end in `/logs`, and `gh api graphql` with an inline query that
  does not contain `mutation`. Anything else is never limited, and neither is a query read from a file or
  `--input`, because the shim cannot tell it from a write. `gh -R owner/repo …` is classified the same way.
- **What counts as the same.** The `cksum` of the working directory and every argument, per agent. The directory
  is part of it because `gh pr view` with no argument names a different PR in another checkout.
- **Calls `pan` makes** set `OVERDECK_GH_METERED=1` and are not limited.
- **Stamps.** Each read writes the time to `<guard dir>/gh-stamps/<cksum>`. The sandbox of an isolated Claude Code
  agent cannot write there, so the shim falls back to `<home>/tmp/gh-stamps/<agent id>/`, which it can. It tries
  the guard directory first on purpose: an unsandboxed shim always succeeds there, so it never writes to a path
  that a sandboxed agent could have replaced with a symlink. When neither takes the stamp, the call runs.

A running session keeps the shim it launched with; a new launch gets the new one. Like the other shims this is not
a boundary: an absolute `/usr/bin/gh` bypasses it.

## Agents' reads go through the server (PAN-7439)

After the polling limits, the shim lets the real `gh` ask the dashboard server on `<home>/sockets/github.sock`
(`src/lib/launcher-gh-local-door.ts`). The server asks GitHub over its one connection, and equal reads of several agents
become one request. The rule for kept answers is in [GITHUB-STATE.md](GITHUB-STATE.md#the-local-door).

- **The conditions.** All of these must hold, else `gh` runs as before:
  - the call is a read the polling limits know, or `issue view|list`, `repo view`, `release view|list` or `label list`,
    without `--web` and without input from stdin;
  - the call is not by `pan` (`OVERDECK_GH_METERED=1`), and the role is not `ship`, whose reads guard a merge;
  - none of `GH_TOKEN`, `GITHUB_TOKEN`, `GH_HOST`, `GH_REPO`, `GH_CONFIG_DIR`, `GH_DEBUG`, `GH_ENTERPRISE_TOKEN` and
    `GITHUB_ENTERPRISE_TOKEN` is set, and stdout is no terminal;
  - the socket exists, and the shim can write its guard directory.
- **An isolated agent never uses it.** `sockets/` is one of the `maskedSocketDirs`, the sandbox has no Unix sockets
  (P4), and it cannot write the guard directory. Its `gh` asks GitHub itself. The socket has mode 0600 and gives nobody
  more than the `gh` login of that person does: it answers reads only.
- **How.** `gh` gets a configuration of its own, `<guard dir>/gh-config/config.yml` with `http_unix_socket`, and a made-up
  token, `overdeck.<agent id>.<kept|fresh>`. The real token does not appear there.
- **After a write.** The `gh` shim touches `<guard dir>/last-write` before every call that is no read, the `git` shim
  before a push. For 15 minutes the token then says `fresh`, and the agent gets no kept answer.
- **Without the server.** Both outputs go to files first. When the server is away, ends or refuses, they are thrown away and
  `gh` asks GitHub itself. The server writes the ledger line of a read that it sent, the shim that of any other.

## The quota ledger of an isolated agent (PAN-6862)

The `gh` shim records each call in `<home>/github-quota/ledger-<hour>.jsonl`. That directory is not writable in the
sandbox, and stays so: the dashboard reads rate-limit samples there to decide when to pause. When the append fails, the
shim writes the same line to `<home>/agent-caches/<kind>/<id>/github-quota/` instead, which only that agent's sandbox
can write. Both paths are fixed at launch, and an unsandboxed shim always succeeds in the first one.

- **Reading.** `readLedgerWindow` adds those files through `src/lib/github-quota/agent-ledger.ts`, so `pan doctor
  github-quota` and the dashboard count them under `agent`. The content is untrusted input: symlinks and anything that
  is not a regular file are skipped, at most 1 MB of a file is read, and each entry is rebuilt. Only the time, pid,
  bucket, `op` and `family` come from the line, each checked. The agent id is the directory name, the cost is always
  1, and a line can never be a sample or a refusal. An agent that makes its directory unreadable hides only its own
  lines. What is left to an agent is a wrong count of its own calls.
- **Lifetime.** `revokeAgentMcpTokens` deletes the cache when the agent stops, then copies the checked entries of the
  current and previous hour into the shared ledger (`foldAgentLedger`). When the delete fails nothing is copied, so no
  call counts twice. Files older than 3 hours are deleted on the
  hour rollover, like the shared ones.
- **Not covered.** A `gh` call that `pan` makes inside the sandbox is metered by `pan`, not by the shim
  (`OVERDECK_GH_METERED=1`), and its line is still lost there.

## Adding a forwarded verb

1. Add a row to the family file in `src/dashboard/server/services/self-cli-verbs/` (`core`, `messaging`,
   `planning`, `review`, `swarm`, `misc`). Read the verb's commander definition first:
   `positionals` may not be more than the command takes, because commander refuses the rest.
2. List only the roles that run it. Set `issuePositional` or `issueFlag` when the verb names an issue.
3. Allow flags exactly as the verb defines them, minus anything that selects another agent, issue, session, model
   or harness, or that forces or bypasses a gate. A flag the verb reads as a file is `workspacePath`; a path
   positional goes in `pathPositionals` and must be the last positional. Never add `help` to a row's flags: the
   CLI runs help locally.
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
| P25 | `allowAllUnixSockets: false` | `socket(AF_UNIX)` is `EPERM`; Node `fork` IPC (a socketpair) still works |
| P26 | the D-8 git allowlist in a linked worktree | commit, merge, fetch, push and status work; `config`, `config.worktree` (shared and own), `commondir`, `gitdir`, `hooks/`, `info/`, `packed-refs` and another worktree's dir are read-only |
| P27 | `bun install` and `npx vitest run` with private caches and no Unix sockets | both work |
| P28 | the Read tool on a workspace symlink to a `Read(//…)`-denied file or directory | refused: the rule matches the target |
| P29 | Claude Code started in a linked worktree | it mounts the shared git dir writable (protecting `hooks/`, `worktrees/`, `objects/info`), so only named denies keep its other entries read-only |
| P30 | a `denyWrite` path that does not exist | creation is refused, and the path reads as `EACCES` inside the sandbox: git then fails on a missing `commondir` (`git fetch`, `git branch`, `git worktree list`) |
| P31 | the rendered policy in a linked worktree of this repo | commit, fetch, merge, `git push --dry-run` with the repo's real helper chain, `git branch`, `git log --all` and `git worktree list` work; `mv`, `rm` and `ln -sf` over the own `config.worktree`, `commondir` and `gitdir` fail; every top-level entry present at launch is read-only |
| P32 | `CLAUDE_ENV_FILE` set by the launcher | Bash commands see its exports; a hook does not |
| P33 | the `tsx` CLI with Unix sockets denied | fails (`listen EPERM` on its IPC pipe); `node --import tsx` works, and the CLI transport reaches `/api/health` through the proxy |
| P34 | missing mandatory-deny paths under the cwd (Claude Code 2.1.346) | bubblewrap makes a 0-byte `0444` file on the host for each while the command runs; with Overdeck's `.claude` deny only the 11 root names appear; Claude Code deletes them afterwards |
| P35 | the path a PreToolUse hook receives (Claude Code 2.1.354, 2026-12-21, Write tool) | already trimmed and absolute: "  ~/a" arrives as $HOME/a, "  b" as <cwd>/b, "~/c   " as $HOME/c, "~nouser/x" as <cwd>/~nouser/x |
| P36 | a session started in a subdirectory that has its own `.claude/settings.json` and `.mcp.json` | its hooks run outside the sandbox, with `-p` and interactively; trust recorded for the repository root covers it and an item worktree |
| P37 | `denyWrite` or `Edit(…)` with `**/.claude`, then a write from Bash | not enforced on Linux; a literal existing path is, and its parent cannot be renamed. A literal path whose parent is missing makes that parent appear while a command runs |
| P38 | `Edit(//root/**/.claude/**)` and the Write tool | refused, also for a path that does not exist yet |
| P39 | `--setting-sources user` | no project or local settings, hooks, status line, `apiKeyHelper`, plugins, `.mcp.json`, skills, agents, rules or `CLAUDE.md`; user settings, `--settings`, `--mcp-config` and `--append-system-prompt-file` still apply, on `--resume` too. `CLAUDE.md` read natively follows a link out of the repository |
| P40 | `denyRead` on `~/.claude/projects` with `allowRead` on one directory in it | Bash lists and reads only that directory, and cannot write to it; it may be created after the settings are written |
| P41 | `denyRead` on a file | the file still exists as a device, and reading it is `EACCES` |
| P42 | an exception to a `Read(//dir/**)` deny | none works: `!` rules on an absolute path (three spellings) reopen nothing, and `[!x]` and `[^x]` do not negate. Positive classes (`[a-m]*`) work, without regard to case |
| P43 | a Read deny on the agent's own project directory | the Read tool cannot open the saved output of a large command |
| P44 | the complement rules, also with 3,000 sibling directories | the own directory opens; siblings, longer and shorter names and workspace links to them are refused; no measurable delay |
| P45 | auto memory in a linked worktree with the primary checkout's directory denied | the `MEMORY.md` index still loads; its files are refused |
| P46 | the launcher Overdeck generates, in a scratch home | start, `--resume`, `/compact` and a turn after it finish; hooks read the transcript and the env file; the read-only `pan` verbs run without an env-file error; a real model reads its saved output |

P25–P33 ran on Claude Code 2.1.336 with a scratch `socat` on `PATH`. P36–P39 ran on 2.1.354 (2026-12-22) in a scratch
project against a local stand-in for the model API, P39 through the launcher Overdeck generates. P40–P46 ran on 2.1.355
(2026-12-22) the same way, P46 also against the real API.

Hooks, stdio MCP servers and the status line run outside the sandbox. Without bubblewrap or socat Claude Code runs
unsandboxed unless `sandbox.failIfUnavailable` is set.

## The browser (PAN-6042)

The server browser runs outside the agent sandbox: Chromium is a child of the dashboard, under the
dashboard user, and it is a loopback peer the dashboard trusts. An isolated agent drives it only
through `/api/browser/agent/*` with its own agent token (scope `tell` for mutations), so the
browser must not become a way around isolation:

- **Blocked ports and hosts.** No tab can load the dashboard API port(s), the supervisor (API port
  + 1), the dev UI port, CLIProxy (8317), the key proxy (12436), the dashboard's own host names
  (default-port trusted origins and the Traefik apex), or link-local and metadata addresses. The
  blocks are request-level (PAC, context request routing, per-tab CDP blocks and the document
  check), so redirects, scripts, workers, service workers, frames, popups and WebSockets are
  covered. See `docs/BROWSER-ARCHITECTURE.md` "Navigation policy".
- **Upload roots.** `browser_act upload` reads files as the dashboard user, so each file must lie
  inside the caller's roots: an issue agent's workspace, a conversation's working directory, or
  `~/.overdeck/tmp`. Anything else is `browser_upload_path_denied`. The dashboard opens each path
  once, checks where the open file is (not what the path resolved to earlier), reads the bytes
  from that handle and gives the page the bytes, never a path (`agent-upload.ts`). Only regular
  files are read, and one upload takes less than 50 MiB.
- **Sign-ins (PAN-7797).** While a person signs in for an agent, no agent can read or drive the tab or a
  tab opened from it (`browser_sign_in_pending`), so no agent sees a typed password or code. The page's
  console and network entries are deleted before the block ends. Only a person's session can end the
  request (`isPersonCredential`), not the internal token. What the agent gets is the signed-in tab.
- **Write roots (PAN-6043 D-16).** The browser writes agent files as the dashboard user only to
  `~/.overdeck/tmp/browser-captures/<agent>`, `~/.overdeck/tmp/browser-downloads/<agent>` and a
  `browser_download path` whose real folder lies inside the caller's roots (an existing file is
  refused); anything else is `browser_write_path_denied`. A sign-in `passwordFile` must resolve
  inside the caller's roots or its request_secret folder (`browser_secret_path_denied`).
- **Staging (PAN-6257).** File-chooser uploads stay in memory. Dropped files and bridged upload
  bytes are staged under `~/.overdeck/browser/staging/`, which is outside every isolated agent's
  write roots; each folder (0700) and file (0600) is created exclusively, so a planted entry or
  link fails instead of being followed. Isolated agents can still read the staging folder
  (unchanged).
- **Scope and cookies.** An agent reaches only its own issue's or conversation's tabs, opens tabs
  in the Agents profile (not the operator's cookie jar), and cannot run scripts in another
  profile's tab. The fence classifies the `/api/browser/agent/*` writes as `handler`: the route
  takes the caller from the credential and answers `tab_not_found` for any other tab.

Residual: a harness's own loopback server on an ephemeral port is not named by any rule;
`browser.agent_access.private_network: none` blocks all loopback. An OpenCode agent's control server
refuses requests without its password (next section).

## OpenCode's control server (PAN-6256)

`opencode acp` 1.x serves an HTTP API on a loopback port. The ACP host (`src/lib/acp/host.ts`) generates a
password at every launch (`src/lib/acp/opencode-server-auth.ts`), passes it to the child as
`OPENCODE_SERVER_PASSWORD` and records it in `<home>/agent-tokens/opencode-server/<agentId>` (0700/0600).
`agent-tokens/` is always read-denied and only `agent-tokens/<agent|conversation>/<own id>` is re-allowed, so
no isolated agent can read it. OpenCode answers 401 to any other caller, whatever its `Host` or `Origin`.

- **Callers.** The host's permission watchdog and stall check, the companion terminal's session probe, and
  `opencode attach`. A new caller goes through `fetchOpenCodeServer` or `openCodeServerAuthHeaders`.
- **Never in an argv.** The companion passes the file's path, not the value (`withOpenCodePasswordFile`).
- **Redaction.** OpenCode's tools inherit the variable, so a tool can print it. The host replaces the value
  with `<REDACTED>` in the transcript, the pane log, the launch error and protocol captures, also when streamed
  text splits it over several events (a capture of such a split is not covered). OpenCode's own
  session database is not covered.
- **Cleanup.** `revokeAgentMcpTokens` deletes the file on the stop paths; a relaunch replaces it.
- **Agents launched before the change** have no file. Their server stays open until they restart, and the
  dashboard talks to it without credentials.
- **Residual.** Agents on harnesses with no OS sandbox run as your user and can read the file (#6004).
- **OpenCode 2.x (PAN-7028)** has no port Overdeck chooses, so no password file is written and one left by a
  1.x launch is deleted. 2.x generates its own password for its private server, and Overdeck never reads that
  port or password. `prepareOpenCodeLaunch` picks the mode from the probe in `src/lib/acp/opencode-probe.ts`,
  which refuses a version it does not know. A 2.x launch still sets a random `OPENCODE_SERVER_PASSWORD` that is
  recorded nowhere, so a 1.x binary behind a stale probe answer is never an open server; the launch then fails
  when `initialize` reports the other major version.

PAN-6755: the operator's claude.ai connectors (the claude.ai "Overdeck" connector among them) act with the
operator's claude.ai OAuth grant, not the agent token, so the fence never sees them. `claudeLaunchEnv`
(`src/lib/terminal-backends/launch.ts`) sets `ENABLE_CLAUDEAI_MCP_SERVERS=false` on every Claude Code pane whose
role is not `conversation`, whatever the isolation switch says. That variable drops only the claude.ai connectors
(Claude Code 2.1.353); `--strict-mcp-config` would also drop the user-scope servers.

## Residual risks

R-1 … R-17 are listed on the user page (follow-ups: R-1 and R-13 epic #6004, R-7 #5996, R-10 #5997, R-11
#5998, R-13 #6002). Each needs its own issue; none is closed by this design. The page also
lists three gaps the plan critique left open: the external handoff author is not isolated (the forwarded handoff
itself is pinned to `--role=work` and the caller's issue), root registration fails open when the launcher cannot
write its record, and a `workspacePath` value is checked before the self job opens it (a symlink swap in between
is possible).

## Planning checkpoints

- CP-1 (live verification): the review-fix pass ran P25–P33 through `claude -p --settings` with a scratch `socat`
  on `PATH`, P31 against the rendered settings of a real worktree. The full isolated agent launch runs with the
  managed socat from PAN-6073.
- CP-3: `git push -u` with `.git/config` unwritable still pushes and exits 0 (only the upstream write fails), so
  work agents need no change.
- CP-5: codex-cli 0.173 offers no read-deny setting; Codex stays `write-sandbox`.
- CP-6: `muse sandbox --help` documents only Windows setup; no read-deny paths to record.
- CP-7: nothing under `src/lib/remote` copies the internal token to a Fly VM, and remote launches carry no
  isolation.
