plan-digest: 3c1e1ae8362fe23535d32d8dafbe1dbf499c41d24786fa15a3aebe6b4226486d

# PAN-4593 plan critique, round 1

Five findings block the design. First, a Platform scan can run `git reset --hard` in the issue workspace. Second, `semgrep ci` downloads and runs things the consent text never mentions. Third, the plan puts the account token in agent panes that have nothing to use it. Fourth, `--include` treats paths as globs, so a changed `[id]` route is silently not scanned. Fifth, two files the plan must change have no room left under the file-size ratchet. The other findings sharpen the framing or are footnotes.

I checked the PRD's claims against the code at `297e900413c` and against Semgrep 1.180.0's Python source on this machine (`~/.cache/uv/archive-v0/FKxkQONaXstIHMprWgt2U/semgrep-1.180.0.data/purelib/semgrep`, called `$SG` below). These claims held up: the 64-lowercase-hex token shape (`$SG/commands/login.py:147-150`), the deployment probe URL (`$SG/app/auth.py:33,51`), exit 13 for a bad token (`$SG/app/scans.py:424-429`) and for no token (`$SG/commands/ci.py:481-486`), `--config` being refused while logged in (`ci.py:490-493`), and severity mapping for Platform labels (`sast-gate.ts:122-134`).

## blocks-the-design: semgrep ci can git-reset the issue workspace

**Evidence.**
- `semgrep ci` uses a baseline (diff) scan whenever the Platform returns a merge base: `ci.py:866-870` (`if not baseline_commit and scan_handler and scan_handler.project_merge_base: final_baseline_commit = scan_handler.project_merge_base`). The Platform's response controls this, and Overdeck cannot turn it off through argv. What I proved is the client code path. I could not verify when the Platform actually returns a merge base for a local, non-CI run.
- In 1.180.0 the baseline context does this inside the scan cwd (`$SG/git.py:526-541`): if the tree is clean, it runs `git reset --hard <merge_base>`, scans, then runs `git reset --hard <head>` in a `finally`. If the tree is dirty, it runs `git worktree add` in the shared `.git` (`git.py:543-571`). The comment says an env var `SEMGREP_DIFF_SCAN_USES_GIT_RESET` controls the choice, but the code no longer reads it. A grep for that name finds only comments.
- The gate runs the scanner with `cwd: root.dir`, which is the live issue workspace (`sast-run.ts:261`). At the timeout it sends SIGKILL to the whole process group (`sast-run.ts:97-104`), so Python's `finally` never runs.

**Consequence.** If the scan is killed during the baseline, the feature branch is left hard-reset to the merge base. Its commits survive only in the reflog, and the agent's next commit lands on the wrong base. With a dirty tree, a kill leaves a stale worktree registered in the shared repository. Even when nothing is killed, the final `reset --hard <head>` throws away any edit the work agent made while the scan ran. The plan says it preserves "timeout/process-group kill" behavior, but that behavior is safe for `semgrep scan` and unsafe for `semgrep ci`.

**Smallest change.** Run the Platform scan in a disposable checkout, never in `root.dir`. For example: `git worktree add --detach <scratch> HEAD`, copy the changed `targets` from the workspace into it, scan there, and remove it in a `finally` on the Node side. Add a test asserting that the Platform scanner cwd is not the workspace. If the operator rejects that, the fallback is a SIGTERM-then-grace kill for Platform scans plus an explicit doc warning. That fallback still leaves the concurrent-edit loss.

## blocks-the-design: semgrep ci pulls the Pro engine and runs undisclosed products

**Evidence.**
- With a token, `semgrep ci` defaults to the Pro intrafile engine (`$SG/engine.py:74-80`). If the Pro binary is missing, it calls `run_install_semgrep_pro()` (`ci.py:803-804`). That function downloads `semgrep-core-proprietary` and writes it next to the pinned `semgrep-core`, inside Overdeck's managed tool environment (`$SG/commands/install.py:52-66,154-200`). The first Platform gate therefore downloads an unpinned proprietary binary into `~/.overdeck/tools/semgrep`, inside the 300-second gate timeout (`semgrep.ts` `timeout_seconds: 300`). Neither `pan install` nor doctor knows about that binary.
- `semgrep ci` also runs every product the deployment enables. Secrets runs when `"secrets" in scan_handler.enabled_products` (`ci.py:747-751`), and Semgrep Secrets checks found secrets with validators. Supply Chain runs when `"sca" in enabled_products` (`ci.py:757`) and uploads `lockfile_dependencies` (`app/scans.py:792-794,833`).
- `app/scans.py:780-787` says that only partial scans send `skipped_subprojects`, "so that the app does not treat the dependencies they would have contributed as removed." A non-partial scan narrowed by `--include` sends no such list.
- The upload metadata includes the commit author's name and email, the commit title, the repository URL and the branch (`$SG/meta.py:242-278`).
- FR-6, FR-13 and the consent text name only "finding data, repository/commit metadata, and deployment-policy lookup." The exact-argv AC (`platform-gate.ac2`) leaves no room for an engine or product flag.

**Smallest change.** Decide the engine in the PRD. One option is `--oss-only`, which is a scan option `semgrep ci` accepts. It keeps the pinned binary and also turns Secrets off (`ci.py:747-751`). The other is to provision Pro in `pan install`/`pan sync` for the Platform tier and add a doctor row for it. Then extend FR-6/FR-13, the consent dialog and the `semgrep.mdx` egress table: when the deployment enables Supply Chain, the dependency inventory is uploaded; when it enables Secrets, secret validation runs (unless `--oss-only`); and the author name and email are sent. Update `platform-gate.ac2` to the chosen argv.

## blocks-the-design: Platform token reaches agent panes with no consumer

**Evidence.** Every Semgrep process an agent pane can start strips the token:
- The MCP server runs `/usr/bin/env -u SEMGREP_APP_TOKEN …` (`src/lib/semgrep/in-session.ts:96`), and the PRD keeps that.
- The post-edit hook deletes the token (`sync-sources/hooks/semgrep-edit-hook.ts:55-61`), and the PRD keeps that too.
- The skill's only CLI wrapper is `sg() { env -u SEMGREP_APP_TOKEN … }` (`sync-sources/skills/semgrep/SKILL.md:28`). Neither the plan nor its docs item touches it.
- `~/.overdeck/bin` is not on `PATH` (same skill, line 23).

So FR-3's re-add puts an account credential into an LLM-driven shell environment where any `env` or `printenv` call writes it into the transcript, and no Overdeck path uses it. That breaks the plan's own NFR-2. Neither the issue nor the 2026-12-01 operator comment asks for it. The issue says "passed through `buildChildEnv()` only when `tier: platform`", and the gate process satisfies that.

If the operator keeps it anyway, the plan leaves the sub-role source and several launch paths open:
- `buildAgentLaunchConfig` takes no sub-role input (`spawn-prep.ts:657-689`).
- Its resume and restart callers are outside `files_scope`: `resume.ts:446` and `recovery.ts:330,614,657,717`. So is the `messaging.ts:524` fallback relaunch.
- The precedent for recovering the sub-role from state is `launchSemgrepServer` (`src/lib/mcp/agent-injection.ts:98-100`). Reusing it inside `buildAgentLaunchConfig` would need no caller changes, but the plan does not say so.
- On the tmux backend, pane env travels as `tmux new-session -e KEY=value` argv (`src/lib/tmux.ts:556`), which contradicts NFR-1's "not embedded in CLI argv".

**Smallest change.** Delete `resolveSemgrepAgentEnv` and its spawn wiring from WI-1 and from `platform-agent-env`. Keep only the strip and blank in `child-env.ts`. Change FR-3, AC-2 and ac2/ac3 to say that no agent pane gets the token, in either tier.

## blocks-the-design: schema.ts and merge.ts have zero file-size headroom

**Evidence.** Line counts against the last allowlist row (`scripts/file-size-allowlist.txt`, where the last row wins):
- `src/lib/config-yaml/schema.ts`: 1114 lines, allowed 1114.
- `src/lib/config-yaml/merge.ts`: 1045 lines, allowed 1045.
- `src/lib/agents/spawn.ts`: 1086 lines, allowed 1089.

`scripts/lint-file-size.sh:172-174` fails as soon as `n > allowed`. WI-1 step 2 adds `semgrep?: string` to two schema shapes (`schema.ts:539-552`, `844-857`) and a `resolveEnvVar` branch to `merge.ts:640-703`. Every added line breaks `platform-config`'s own `bash scripts/lint-file-size.sh` step, and NFR-6 forbids raising the row. The spawn.ts wiring (an import plus two overlay sites) needs about 4–6 lines, against 3 lines of headroom. That wiring goes away if the previous finding is accepted.

**Smallest change.** Put the offset in the PRD. For `merge.ts`, replace the separate `voyage` and `typesafe` blocks (`merge.ts:649-655`) with one loop over the non-provider keys `['voyage', 'typesafe', 'semgrep']`, which saves lines overall. For `schema.ts`, either move the shared non-provider key fields into one type that both shapes reuse, or keep `semgrep` out of the shared `ApiKeys` types and read raw `api_keys.semgrep` in a Semgrep-owned resolver in `semgrep.ts` or `load.ts`. Name the exact lines in the PRD.

## sharpens-framing: generic settings GET will expose api_keys.semgrep

**Evidence.** `GET /api/settings` returns `maskSettingsSecrets(loadSettingsApi(), …)` (`src/dashboard/server/routes/settings.ts:132`). `loadSettingsApi` returns `api_keys: config.apiKeys` (`src/lib/settings-api.ts:643`). `maskSecret` keeps the last 4 characters for values of 16 characters or more (`packages/contracts/src/settings-secrets.ts:13,34-37`), and it masks every `api_keys` entry (lines 109-118). Once FR-2 adds `apiKeys.semgrep` with the environment fallback, the generic route returns a mask plus the last four characters for both config-held and environment-only tokens. Decision 8 says the dashboard "never receives a mask or secret value", and `settings-api.ts` is in no `files_scope`. The save side is safe, because `settings-api.ts:907-919` lists known keys and `setBlockMergePreserving` keeps the rest.

**Smallest change.** Omit `semgrep` from the `api_keys` projection at `settings-api.ts:643`, add `settings-api.ts` to `platform-settings-consent` scope, and add a test that `GET /api/settings` has no `api_keys.semgrep`. Or weaken Decision 8 to apply only to the Semgrep door. For `tokenSource`, reuse `fileHeldSecrets`/`rawSecretReferences` (`src/lib/config-yaml/secret-references.ts:45-63`) rather than new raw-YAML logic, so `$VAR` references count the way the settings API already counts them.

## sharpens-framing: redaction ACs conflict with the existing env-assignment rule

**Evidence.** I ran today's code with `npx tsx` and a 64-hex value:
- `SEMGREP_APP_TOKEN=<hex>` becomes `SEMGREP_APP_TOKEN=[REDACTED]`. `ENV_ASSIGNMENT_PATTERN` (`secret-redaction.ts:5`) claims the range from the name onward, and `redactRange` keeps the earlier, wider range, so a value-only range starting later never shows. That makes `semgrep-token-redaction.ac2` ("replaces … with `[REDACTED_SEMGREP_TOKEN]`") unreachable for the shell form unless overlap priority changes, which ac4 makes risky.
- `api_keys:\n  semgrep: <hex>`, the exact shape `config.yaml` stores, is neither redacted nor blocked today.
- `{"semgrep_token": "<hex>"}` is neither redacted nor blocked today (`\btoken` fails after `_`).

The plan's regex description ("`semgrep` with `token`/`api_key` context") does not say whether the nested YAML form is covered.

**Smallest change.** Say that for `NAME=value` forms the existing `SEMGREP_APP_TOKEN=[REDACTED]` output stays, and that `findSecretMatches` still reports `semgrep-token` there. Restrict ac2's exact replacement text to forms the env rule does not already cover. List the nested `api_keys:` / `semgrep:` YAML form as required or explicitly out of scope, with a test either way.

## blocks-the-design: --include globs silently skip bracket paths

**Evidence.** `--include` is a pattern option that `semgrep ci` shares with `semgrep scan` (`$SG/commands/scan.py:169-172`). I ran the pinned binary (`uvx --from semgrep==1.180.0 semgrep scan --config <local rule> --include=<p> --json`) in a scratch repository holding `index.js`, `a/index.js` and `app/[id]/page.js`, then read `paths.scanned`:

- `--include=index.js` scanned `["a/index.js","index.js"]`, because an unanchored name matches at any depth.
- `--include=app/[id]/page.js` scanned `[]`. The brackets are a glob character class, so the changed file is not scanned at all.
- `--include=/index.js` scanned `["index.js"]`, and `--include=/app/\[id\]/page.js` scanned `["app/[id]/page.js"]`.

With WI-2's literal `--include <target>` pairs, a diff that touches a Next.js-style `[id]` route sends Platform a scan with zero findings for it, and Overdeck counts that as a clean scanned repository. That is a false clean. Unanchored root-level names also scan and upload unrelated files with the same name. Decision 3's claim that includes "preserve the current changed-file boundary" is false as written.

**Smallest change.** Make `buildSemgrepCiArgv` emit `--include=/<path>`, anchored, with the glob metacharacters `[ ] * ? \` backslash-escaped. The `=` form also keeps a leading `-` from being read as a flag. Add argv tests for a root-level file, a `[id]` path and a leading-dash name in `tests/unit/lib/cloister/sast-gate.test.ts`, and add that file to `platform-gate`'s `files_scope`. Update Decision 3 and `platform-gate.ac2` to say "anchored, escaped include patterns".

## sharpens-framing: blanking the token also reserves it in project secrets files

**Evidence.** `src/lib/projects/launch-env.ts:36-37` treats every `BLANKED_PROVIDER_ENV` key as reserved, so a project's `workspace.env.secrets_file` can no longer supply it. With WI-1 step 3, a project secrets file that sets `SEMGREP_APP_TOKEN` starts dropping it with a warning. The PRD does not mention this change.

**Smallest change.** State it in FR-3 and in `configuration/semgrep.mdx`, and add a `readProjectSecrets` test case. It is the right least-privilege behavior, but it changes what operators see.

## sharpens-framing: consent save cannot observe its own result

**Evidence.** `useSemgrepSettings().save` merges patches into `pendingRef` and returns `void` (`useSemgrepSettings.ts:117-121`). Errors only set `serverError`. The consent modal (ac3: "valid confirm saves once", "confirm without token is refused") cannot tell whether its `{tier, token}` PUT succeeded. If another edit is pending, it rides in the same request, so a 400 on the token also rejects the unrelated change.

**Smallest change.** Add an awaited, non-coalescing `saveTierConsent(patch): Promise<void>` to the hook. The modal closes only when it resolves and shows the error inline otherwise.

## footnote: Platform record and output still name Local configs

`decideSastGate` prints `configs ${input.configs.join(', ')}` (`sast-gate.ts:335`), and `sast-run.ts:321` writes `configs` into `sast-latest.json`, which feeds review context. In Platform mode that line reads `p/default`, which was never used. Add `tier` to `SastLatestRecord` and the summary line, and print "Platform policy" instead of configs.

## footnote: redact scanner stderr tails and honor SEMGREP_APP_URL

For non-13 Platform exits, `sast-run.ts:279-283` copies `tail(stderr)` into the note. Pass it through the existing `redactEnvValues(text, [token])` (`src/lib/child-env.ts:118-121`) rather than relying only on the exit-13 special case. Doctor hard-codes `semgrep.dev`, but the CLI honors `SEMGREP_URL`/`SEMGREP_APP_URL` (`$SG/env.py:77-79`). Use the same base URL in the probe, or document that doctor checks only semgrep.dev.

## footnote: files_scope and edges gaps

- `tests/lib/child-env.test.ts` is in `platform-agent-env`'s `verify_commands` but not in its `files_scope`. `tests/unit/lib/cloister/sast-gate.test.ts` is in `platform-gate`'s verify list but not its scope.
- `src/dashboard/server/routes/semgrep.ts:7-8` documents the GET and PUT bodies and will be stale after the change.
- `platform-docs` has no incoming `blocks` edges. Three items list it in `foundationFor`, but only `src/lib/xbrief/quality-lint.ts` reads that field, so it does not order work. The docs item can start before the behavior it documents exists. Add `blocks` edges from `platform-gate`, `platform-settings-consent` and `platform-doctor`.

## footnote: the deployment can override --no-suppress-errors

`ci.py:590-592` lets a deployment set `always_suppress_errors`, which "overrides the CLI flag". A scanner error then exits 0. `parseSemgrepJson` reads only `results` (`sast-gate.ts:141-148`). If Semgrep still prints a JSON report with an `errors` array, Overdeck records a clean scan. FR-8 assumes `--no-suppress-errors` always holds. Either treat a non-empty top-level `errors` array as a scanner error in Platform mode, or note the override in `docs/PIPELINE-GATES.md`.
