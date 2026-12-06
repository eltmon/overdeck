plan-digest: 6070e87aef31171a04bf76f2a579b0b862c9e6f7773ce914ba5d8a71e3249aee

# PAN-4593 plan critique, round 2

Checked against `feature/pan-4593` at `297e900413c` and the pinned Semgrep 1.180.0 Python source (uv cache: `~/.cache/uv/archive-v0/JwqjLgKaqJh-d0Et-_U1A/lib/python3.13/site-packages/semgrep`, `semgrep-1.180.0.dist-info`). I found two `blocks-the-design` findings, four `sharpens-framing` findings and one footnote.

## blocks-the-design: Disposable clone becomes the Semgrep project name

Evidence: `semgrep ci` with no CI provider variables uses `GitMeta` (`meta.py` `generate_meta_from_environment`, final `else`).
- `GitMeta.repo_name` returns `SEMGREP_REPO_NAME` when that variable is set. Otherwise it returns `f"local_scan/{os.path.basename(git rev-parse --show-toplevel)}"` (`meta.py` lines ~111-127). WI-3 step 5 makes the toplevel a **random** directory under `~/.overdeck/tmp/semgrep-platform/`. So every gate run reports to a new Semgrep project named `local_scan/<random>`. This spams the customer's deployment with projects, and findings never build history or triage state in one project. Without the clone, the name would still be `local_scan/feature-pan-NNNN`, one project per issue.
- `GitMeta.branch` returns `SEMGREP_BRANCH` when set. Otherwise it returns `git rev-parse --abbrev-ref HEAD`. WI-3 detaches the clone, so the branch is the literal `HEAD`.
- No baseline is passed, so `is_full_scan = merge_base_ref is None` is `True` (`meta.py` ~231). Every run is reported as a **full** scan of that ref, even though it contains only the `--include` subset. `to_project_metadata` sends `repository`, `repo_display_name`, `branch`, `is_full_scan`, the commit author name and email, and the commit title.
- The child env is `buildChildEnv(process.env)`. Any `SEMGREP_PR_ID`, `SEMGREP_PROJECT_ID`, `SEMGREP_REPO_DISPLAY_NAME`, `SEMGREP_COMMIT`, `SEMGREP_BASELINE_REF`/`SEMGREP_BASELINE_COMMIT` (`scan.py:131` envvar), `SEMGREP_AUDIT_ON` or `SEMGREP_SUPPRESS_ERRORS` the dashboard inherits will steer the report. A CI detector variable (`GITHUB_ACTIONS`, `GITLAB_CI`, `CIRCLECI`, `JENKINS_URL`, `BITBUCKET_BUILD_NUMBER`, `BUILD_BUILDID`, `BUILDKITE`, `TRAVIS`, `SEMGREP_MANAGED_SCAN`, `SEMGREP_MCP`) switches to a different metadata class entirely.

Smallest change: in WI-3 / FR-5, make the Platform child env set `SEMGREP_REPO_NAME` and `SEMGREP_BRANCH` explicitly. Derive the repo name from the real origin URL's `owner/repo` path, falling back to the repo root's basename. Take the branch from the live workspace (`git rev-parse --abbrev-ref HEAD` in `root.dir`, or `feature/<issue>` when that is detached). Optionally set `SEMGREP_REPO_URL` instead of restoring origin in the clone. The env must delete every other inherited `SEMGREP_*` metadata or behavior variable listed above, plus the CI detector variables. Add exact-env assertions to `sast-run.test.ts`. List repository name, branch and "reported as a full scan of the changed files only" in the consent modal and the egress table (FR-6, FR-13, AC-7).

## blocks-the-design: Token isolation misses codex, Prime and Herdr launch paths

Evidence: FR-3, NFR-2 and `platform-token-isolation.ac2` say that no agent or conversation receives the token in either tier. But WI-2 changes only `src/lib/child-env.ts`. The plan also makes `SEMGREP_APP_TOKEN` in the dashboard's process env a supported source. `src/lib/env-loader.ts` loads `~/.overdeck.env` into `process.env`, so an operator who stores it there puts it in the dashboard env. These paths never pass through `buildChildEnv` or `BLANKED_PROVIDER_ENV`:
- `src/lib/codex/app-server-manager.ts:404` spawns the codex app-server agent with `env: withoutGitRepoExecGuard({ ...process.env, ... })`.
- `src/lib/prime-agent/host.ts:363` spawns with `env: { ...process.env, PI_SKIP_VERSION_CHECK: '1' }`.
- Herdr is the default backend. It opens a tab with the launch env, then types the launcher into the pane's interactive shell (`src/lib/terminal-backends/herdr.ts` header, lines 10-37). An operator who exports the token in `~/.bashrc` re-exports it over the blank `""` in that shell. The launcher's own scrub is the `unset` list built from a **separate** `PROVIDER_ENV_KEYS` in `src/lib/agents/provider-env.ts:112-136` (used at `:213` and by `buildSpawnEnvForModel` at `:237`). WI-2 does not touch that list.

As written, the docs would promise "no agent pane receives the token" while codex app-server agents and Prime hosts inherit it directly.

Smallest change: add `SEMGREP_APP_TOKEN` to `src/lib/agents/provider-env.ts` `PROVIDER_ENV_KEYS`. That gives launcher `unset` lines and the `buildSpawnEnvForModel` strip. Delete the key from the env objects at `app-server-manager.ts:404` and `prime-agent/host.ts:363`. Add those three files and their tests to `platform-token-isolation.files_scope`. If that is out of scope, narrow FR-3, AC-2 and the docs to "tmux/Herdr launcher panes" and name the codex/Prime exception.

## sharpens-framing: Doctor app-URL precedence is inverted

Evidence: pinned `semgrep/env.py:78` reads `semgrep_url: EnvFactory(["SEMGREP_URL", "SEMGREP_APP_URL"], "https://semgrep.dev")`. `EnvFactory` returns the first variable that is set, so the CLI prefers **`SEMGREP_URL`**. `semgrep ci` runs through pysemgrep (`console_scripts/entrypoint.py`), and `app/auth.py:33,51` builds `deployments/current` from `state.env.semgrep_url`. FR-9, WI-1 step 2, WI-4 step 1, `platform-config` narrative and `platform-doctor.ac3` all say `SEMGREP_APP_URL` first, "matching the CLI". When both are set and differ, doctor probes a different host than the gate authenticates against.

Smallest change: use `SEMGREP_URL`, then `SEMGREP_APP_URL`, then `https://semgrep.dev`, stripping a trailing `/` like `env.url()`. Apply it everywhere the order appears, including the tests and the docs.

## sharpens-framing: Nested YAML and JSON shapes never reach line-wise blockers

Evidence: the only consumers of `findSecretMatches` call it **one line at a time**: `src/lib/vault/secrets.ts:109` (`scanNewLines`, per transcript line) and `:166` (`scanWipPatch`, per added patch line). A pattern that spans `api_keys:\n  semgrep: <hex>` can therefore never match in production. Transcript lines are JSONL, so a YAML or JSON snippet inside tool output appears with escaped `\n` and `\"`. The planned regexes for `"semgrep_token": "<hex>"` and real-newline YAML would miss those escaped forms. The tests named in WI-6 call `findSecretMatches` on a multi-line string, so they pass while the blocking path catches nothing.

Smallest change: define the line-wise shapes the regex must match. These are `SEMGREP_APP_TOKEN=<hex>`, `semgrep_token`/`semgrep_api_key` with optional backslash-escaped quotes, and a single-line labelled `semgrep: <hex>` when it is under `api_keys`. Accept that the multi-line YAML form is covered only by display redaction, or drop it. Add one test through `scanNewLines` with a JSONL-encoded line.

## sharpens-framing: Full-history clone per scan, unbounded and leak-prone

Evidence: WI-3 step 5 runs `git clone --no-local --no-checkout` from `root.dir` before every Platform scan. `--no-local` re-packs and copies the whole object store. For this repo that is `du -sh .git/objects` = **1.1G**, per verification, per repo. The plan does not say whether the clone runs inside the quality-gate admission slot or under `timeout_seconds`. NFR-8's cleanup happens in Node `finally`, which does not run when the dashboard restarts mid-scan (`pan reload`). Each interrupted run would leave a full clone in `~/.overdeck/tmp/semgrep-platform/`.

I checked an alternative in a scratch repo. `git clone --shared --no-checkout <detached linked worktree path>` succeeds, has the detached HEAD commit, and writes an `objects/info/alternates` file pointing at the common object store. Its own refs, index and worktree registry still isolate `reset --hard` and baseline `git worktree add` from the source repository.

Smallest change: use `--shared` (alternates) instead of `--no-local`, or justify the copy. State that clone, copy and cleanup run inside the admission slot and count against the scan timeout. Add a sweep that removes stale `semgrep-platform/*` directories older than the timeout before each Platform run.

## sharpens-framing: Which process's environment supplies the fallback is unstated

Evidence: the gate runs in the dashboard or verification-worker process (`src/lib/cloister/verification-worker-supervisor.ts` spreads the dashboard's `process.env`), and so does the settings door's `tokenSource`. `pan doctor` runs in the operator's shell. A token exported only in the shell makes doctor report OK while the gate skips "missing token". A token held only in the dashboard env does the reverse. FR-9, FR-11 and WI-7 treat "the environment" as one thing.

Smallest change: state that the authoritative fallback is the dashboard's environment, including `~/.overdeck.env` loaded by `src/lib/env-loader.ts`. Document `~/.overdeck.env` as the recommended place for the variable. Make doctor's message for an environment source say that it read its own environment and that the dashboard reads `~/.overdeck.env` or its launch env.

## footnote: Copy, include-escape and test-scope details

- WI-3's "copy each changed target's current workspace contents" should preserve symlinks rather than dereference them (`fs.cp` with `verbatimSymlinks`, or `lstat` and skip). A changed symlink pointing outside the repository must not have its target's contents scanned and uploaded as finding context.
- Gitignore-style include patterns strip trailing unescaped spaces. The escape set `\[]*?` should also escape a trailing space as `\ `, or such files should be skipped with a note.
- `platform-config.ac4` asserts that `/api/settings` carries no semgrep key or mask. Its files_scope and verify_commands name no settings-api test. `settings-api.ts:643` (`api_keys: config.apiKeys`) is safe today only because `merge.ts:642+` copies `api_keys` key by key. Either add a settings-api test to scope or reword the AC to the normalized-config assertion that is actually run.
- Checked and fine: generic settings saves keep `api_keys.semgrep`, because `api_keys` is always an object and `setBlockMergePreserving` (`settings-api.ts:315`, `:762`) leaves unknown keys alone. Exit 13 is `INVALID_API_KEY_EXIT_CODE` (`error.py:50`). `--oss-only` disables Secrets (`ci.py:741-751`). Deployment `always_suppress_errors` overrides the CLI flag (`ci.py:591`), which justifies the top-level JSON `errors` rule.
