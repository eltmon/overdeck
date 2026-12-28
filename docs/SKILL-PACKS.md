# Skill Packs: Developer Guide

## Overview

A skill pack is a third-party git repository of skills that Overdeck pins to
one trusted commit, or the skills in a project's installed npm packages, pinned
to a text a person confirmed (PAN-7837). Overdeck mounts it into Overdeck-managed Claude Code and Codex
launches. This doc covers the module layout, the data flow from `pan skills
pack add` to a mounted skill, the adapter contract, and how to add a known
pack or write a new adapter. For the operator-facing feature — the quickstart,
the pack catalog, the trust model, and the fork runbook — see
[features/skill-packs.mdx](../features/skill-packs.mdx). For every CLI flag,
see [cli/skills-commands.mdx](../cli/skills-commands.mdx). For what makes a
third-party repository a valid pack, see
[guides/skill-pack-authoring.mdx](../guides/skill-pack-authoring.mdx). For
every config key, see
[configuration/skills.mdx](../configuration/skills.mdx).

## Module map

### `src/lib/skill-packs/`

| File | Responsibility |
|---|---|
| `sources.ts` | The pack registry (`config.yaml` `skills.packs.<id>`) and cache paths; `addPack`, `updatePack`, `removePack`, `syncPack`, `enablePackBrowser`, `disablePackBrowser` |
| `adapters.ts` | `KNOWN_PACKS`, `PackAdapterId`, `detectAdapter`, `readPackManifest`, `notAppliedLabels` |
| `mount.ts` | `buildMount`, `linkClaudeMount`, `writeCodexPackBlock`, `gcMounts`, `removePackFromMounts`, `CODEX_PACK_MARKETPLACE` |
| `render.ts` | `renderRuntimePack`, `isRenderReady`, `gcPackRenders` |
| `browser.ts` | `buildBrowserRuntime`, `isBrowserReady`, `browserDownloads` |
| `gstack.ts` | `GSTACK_SKILL_MAP`, `classifyGstackSkill`, `GSTACK_DISCLOSURE` |
| `deft.ts` | `DEFT_SKILL_MAP`, `DEFT_READONLY_SKILLS`, `applyDeftHostNotice` |
| `ox-build.ts` | `buildOx`, `isOxBuildReady`, `assertGoAvailable`, `oxBuildCommands`, `oxBuildDownloads`, `oxBuildEnv`, `OX_BINARIES`, `OX_BUILD_MARKER`: the `sageox` pack's `go build` of `ox` and its two adapters (PAN-4852) |
| `groups.ts` | `KNOWN_PACK_GROUPS`, `PackGroupError`, `resolvePackGroup`, `listPackGroups`: pack groups (built-in `video` and `frontend`, plus `skills.pack_groups` in `config.yaml`, which overrides built-ins by name); a group is an alias with no state (PAN-5464) |
| `openmontage.ts` | `OPENMONTAGE_EXCLUDED_NAMES`, `OPENMONTAGE_EXCLUDE`, `OPENMONTAGE_DISCLOSURE`: the `openmontage` known pack's curation, frozen at `2e003e6` (PAN-5464) |
| `video-use.ts` | `VIDEO_USE_NOTICE_VERSION`, `VIDEO_USE_HOST_NOTICE`, `applyVideoUseHostNotice`, `requirementsFromPyproject`: the `video-use` mount transform (PAN-5464) |
| `known.ts` | `listAvailablePacks`, `notAddableReason`, `packAddCommand`, `formatAvailablePackLines`, `knownPackSource`, `previewKnownPack`, `addKnownPack`, `serializePackPreview`, `KnownPackError`: the known-pack listing (`pan skills pack list`, `GET /api/skills/packs/available`) and the dashboard add core, which calls `addPack` with the known url and ref; one git operation per pack id at a time in the server process (PAN-5540) |
| `known-pack-types.ts` | `KnownPack`, `KnownPackMcpServer`, `PackApiKeySlot`, `PackAdapterId`. Leaf: `adapters.ts` re-exports them (PAN-7837) |
| `known-frontend.ts` | `FRONTEND_PACKS` (`vite`, `motion`, `stitch`, `tanstack`), spread into `KNOWN_PACKS`, and `KNOWN_PACK_NOTES`: tools without a pack that a search answers with one sentence. Imports types only (PAN-7837) |
| `npm-packages.ts` | `readInstalledPackageSkills`, `packagesHash`, `packageRows`, `snapshotPackageSkills`, `hashSkillDir`: finds the skills of packages a project names, hashes and copies them. Leaf (PAN-7837) |
| `npm-pack.ts` | Add, update and sync of an `npm-packages` pack, `listProjectPackages`, and the check a launch makes: is the installed text one the project confirmed (PAN-7837) |
| `pack-api-key.ts` | Save, delete and state of a pack server's API key, and the header a launch adds; the key never leaves this module except into a launch (PAN-7837) |
| `pack-metadata.ts` | `packMetadata`, `resolvePackAlias`, `resolvePackAliasFrom`: a pack's display name, author, aliases and summary from `KNOWN_PACKS`, and D-4 alias resolution (exact id first, then a registered pack's alias or author, case-insensitive; two matches are ambiguous). Leaf: imports only `adapters.ts` (PAN-6152) |
| `atlassian.ts` | `ATLASSIAN_PACK_ID`, `ATLASSIAN_PACK_URL`, `ATLASSIAN_PACK_COMMIT`, `ATLASSIAN_MCP_HOST`, `ATLASSIAN_MCP_URL`, `ATLASSIAN_OPT_IN_SKILLS`, `ATLASSIAN_DISCLOSURE`, `atlassianBasicAuth`, `withAtlassianAuth`, `atlassianNeedsInteractiveAuth`: the `atlassian` known pack's constants and its Jira Basic auth header (PAN-5165). Leaf: imports nothing from `skill-overrides/`, `projects/` or `mcp/`. |

### `src/lib/skill-overrides/`

| File | Responsibility |
|---|---|
| `resolve.ts` | `CORE_SKILLS`, `resolvePackSkill`, `resolvePackToggle`, `resolveSkillStates` |
| `store.ts` | `setSkillOverride`, `setIssuePipeline`, `listSkillStates`, `loadSkillOverrideLayers`, `issueSkillOverridesPath` |
| `issue-file.ts` | Reads of the issue file (`skills:`, `packs:`, `pipeline:`): `readIssueOverrides`, `readIssuePipelineField`; split from `store.ts` so `deft/issue-pipeline.ts` avoids the store's write-side imports |
| `catalog.ts` | `listSkillCatalog`, `listPackCatalog`, `readInstalledClaudePluginNames`; reads run concurrently through a 32-slot fs limiter, and `listPackCatalog` reuses a manifest while its extract dir keeps the same inode, mtime and ctime (PAN-5238) |
| `launch.ts` | `resolveLaunchPackSelection`, `applyClaudePacks`, `applyCodexPacks`, `applyDeftForLaunch`, `claudeSkillSettingsJson` |
| `launch-pack-mcp.ts` | `resolveLaunchPackMcpServers`: one launch's pack MCP servers, after consent and the collision rules against reserved names (PAN-5165) |
| `launcher-lines.ts` | `launcherSkillOverrideLines`, `deftEnvReadLine`, `launchDirFor`, `skillPackLinkPath`, `claudeSkillOverrideLaunch`, `codexSkillOverrideLines` (leaf module) |
| `launch-record.ts` | `launchRecordPath`, `writeLaunchRecord`, `readLaunchRecord`, `recordHotApply`, `packsOfSelection`: the per-launch `launched-skills.json` (PAN-6239) |
| `effective-skills.ts` | `resolveEffectiveSkills`, `liveState`, `loadEffectiveSkills`: one session's effective skill set for the Skills panel, read-only (PAN-6239) |
| `agent-skills.ts` | `readAgentSkills`: `GET /api/agents/:id/skills` (PAN-6239) |
| `conversation-flags.ts` | `expandConversationSkillFlags`, `resolveConversationSkillFlags` |
| `pack-group-override.ts` | `parsePackGroupOverrideUpdate`, `setPackGroupOverride`: the PUT's `group` branch, writing nothing unless every member is registered (D-11, PAN-5683) |
| `pack-search.ts` | `searchAvailablePacks`: filters the known-pack listing by a query and joins each returned pack's skill ids from `listPackCatalog` (pure; `GET /api/skills/packs/available?q=`, PAN-6152) |

### `src/lib/overdeck/` (skill pack parts)

| File | Responsibility |
|---|---|
| `conversation-skill-apply.ts` | `applyConversationSkills`, `parseSkillApplyBody`, `readConversationSkills`: live apply, including refresh (PAN-5465, PAN-6152) |
| `conversation-skill-hot-apply.ts` | `hotApplyPrecheck`, `hotApplyRun`, `mountedMatchesSelection`, `isLaunchWiredPack` |
| `running-skill-conversations.ts` | `listRunningSkillConversations`: running conversations in scope whose harness takes pack changes, each `hot` or `restart` (PAN-6152) |

The shared search rule lives in `packages/contracts/src/skill-pack-search.ts`
(`packSearchNeedle`, `packMetadataMatches`): a needle matches a pack's id,
`displayName`, `author` or an alias as a lowercased substring; `summary` is
display-only. Every search surface (Skills page, Available packs, the
conversation skill field, `searchAvailablePacks`) uses it.

### `src/lib/deft/` — per-issue Deft pipeline (PAN-4820)

| File | Responsibility |
|---|---|
| `issue-pipeline.ts` | `readIssuePipeline`, `isDeftPipelineIssue`: the issue file's `pipeline: deft` key; errors read as Overdeck |
| `install-snapshot.ts` | `DeftInstallSnapshot`, `readDeftSnapshot`, `writeDeftSnapshot`, `touchedDeftDir`, `legacyDeftExcludeFilePath` (the pre-PAN-4852 exclude file that `uninstall.ts` still clears) |
| `install.ts` | `installDeftIntoWorktree`, `runDirectiveInstall` (npm/pnpm launcher, or `bun add` plus runtime setup for Bun); hides the deposit through `src/lib/git/worktree-exclude.ts` |
| `uninstall.ts` | `removeDeftInstall`: exact undo from the snapshot |
| `lift.ts` | `withDeftInstallLifted`, `DeftLiftError` |
| `archive.ts` | `planDeftArchive`, `saveDeftState`, `isDeftArchiveCurrent`, `isNativeDirectiveProject` |
| `merge-guard.ts` | `evaluateDeftMergeGuard`, `deftMergeGuardForIssue`, `detectDrift`, `raiseDeftDriftDecision` |
| `policy.ts` | `readDeftPolicy`, `requireHumanMergeOf`, `deftAutoMergeHold` |
| `role-refusal.ts` | `assertRoleRunsOnPipeline`, `DeftPipelineRoleRefusedError` |
| `kickoff.ts` | `buildDeftWorkAgentPrompt`, `DeftNotInstalledError` (template `src/lib/cloister/prompts/work-deft.md`) |
| `switch.ts` | `useDeftPipeline`, `backToOverdeck` |
| `state-reader.ts` | `readDeftIssueState`, `summarizeDeftIssueState`: parses Directive's state files in the worktree for the dashboard (fs only, never throws; PAN-4849) |
| `escalations.ts` | `resolveDeftEscalation` (atomic rewrite of `.deft/escalations/<id>.json`), `notifyEscalationResolved` |
| `pending.ts` | `deftEscalationQuestions`, `deftMenuQuestion`, `deftIssueForAgent`: Deft escalations and menus as pending questions (read side, imported by `agent-enrichment.ts`) |
| `pending-answer.ts` | `answerDeftEscalation`, `answerDeftMenu`, `mapDeftEscalationAnswer`: the question dialog's answers (split from `pending.ts` to keep agent delivery out of the enrichment's imports) |
| `menu-parser.ts` | `parseDeftMenu`: Deft's numbered menu ending Discuss/Back |
| `signoff.ts` | `signOffDisposition`: human-event sign-off of a scope item's disposition |
| `review-cycle.ts` | `deriveDeftReviewCycle`, `countSeverities`: pure review-cycle view model (reconstructed rounds, exit predicate, lease) |
| `review-cycle-load.ts` | `loadDeftReviewCycle`, `listFixBatchCommits`: loads the review-cycle inputs (cached PR loaders, one async `git log`) |

### Deft pipeline

`pan skills deft use|back|save|show` (`src/cli/commands/skills-deft-pipeline.ts`)
switch one issue onto Deft Directive's pipeline. The install snapshot is
`<worktree>/.overdeck/deft-install.json`; the hide is the `deft` block in
`<git-dir>/info/overdeck-exclude` (shared with SageOx, see below); the run summary is
`<worktree>/.overdeck/deft-run-summary.jsonl`. The lift wraps
`rebaseFeatureBranch` (`src/lib/cloister/merge-rebase.ts`), each repo sync in
`syncMainAcrossWorkspaceRepos` (`src/lib/cloister/sync-main-workspace.ts`), and
the merge train's sibling rebase and force-push (`rebaseSibling` in
`src/lib/cloister/merge-train-deps.ts`).
The merge gate (`evaluateIssueMergeGate`, `src/lib/cloister/merge-gate.ts`)
waives approval at head for a Deft issue and runs `deftMergeGuardForIssue`
through `evaluateRepoMergeGuards` (`src/lib/cloister/repo-merge-guards.ts`);
`forgeMergeGate` raises the drift decision, and the forge-merge route calls
`evaluateRepoMergeGuards` itself. `startRequestReviewPipeline`, `spawnReviewRoleForIssueBody` and
`spawnRun` keep Overdeck review and test agents off Deft issues; the derived
state treats `deftPipeline` as approved; the auto-merge schedule route,
scheduler and executor apply `deftAutoMergeHold`. User guide:
`features/skill-packs.mdx`, "Running an issue on Deft".

### `src/lib/sageox/` and the shared hide — SageOx (PAN-2444, PAN-4852)

| File | Responsibility |
|---|---|
| `disclosure.ts` | `SAGEOX_DISCLOSURE` (leaf module) |
| `config.ts` | `sageox_upload` and `sageox_binding: committed` in `projects.yaml`: `readSageoxUpload`, `setSageoxUpload`, `readSageoxBindingCommitted`, `setSageoxBindingCommitted` |
| `probe.ts` | `probeOxHostContract`: `ox host-contract --json` with a 2 s timeout |
| `binary.ts` | `resolveOxBinary`: the built `<packdir>/<commit>/bin/ox` for the trusted commit; no `PATH` fallback |
| `binding.ts` | The binding store: `bindingDir`, `readBinding`, `writeBinding`, `defaultBranchTracksSageox`, `readSageoxLinkState` |
| `placement.ts` | `sageoxDirState` (tracked, placed, hand-made, absent), `ensureSageoxPlaced`, `removeSageoxPlacement`, `PLACEMENT_MARKER` |
| `launch.ts` | `resolveSageoxLaunch`, `oxHookCommand`, `sageoxClaudeHooks`, `SAGEOX_CLAUDE_EVENTS` |
| `codex-hooks.ts` | `writeSageoxCodexHooks`, `removeSageoxCodexHooks`, `codexHookTrustHash`, `SAGEOX_CODEX_EVENTS` |
| `link.ts` | `linkSageoxProject` (`pan skills pack sageox link`), `sageoxAuthFilePath` |
| `commit.ts` | `commitSageoxBinding` (`pan skills pack sageox commit`), `SAGEOX_LINK_BRANCH` |
| `merge-guard.ts` | `evaluateSageoxMergeGuard`, `readSageoxChangedPaths`, `sageoxMergeGuardForIssue` |
| `../git/worktree-exclude.ts` | `excludeTarget`, `setExcludeBlock`, `readExcludeBlock`, `removeExcludeBlock`: owner blocks (`deft`, `sageox`) in `<git-dir>/info/overdeck-exclude` for a linked worktree, or in `info/exclude` for the primary checkout |
| `../cloister/repo-merge-guards.ts` | `evaluateRepoMergeGuards`: the Deft guard, then the SageOx guard; the first refusal wins |

### SageOx

The `sageox` pack builds `ox`, `ox-adapter-claude-code` and
`ox-adapter-codex` into `~/.overdeck/packs/sageox/<commit>/bin/` with Go's
caches under `~/.overdeck/packs/sageox/go/` (`oxBuildEnv`). The build marker
`bin/.overdeck-ox-build.json` (`OX_BUILD_MARKER`) is written last; a build is
ready only when it names the trusted commit and `bin/ox` is executable. Only
`add`, `update` and `sync` build; launches, probes, hooks and doctor use the
built binary (`resolveOxBinary`). `scripts/check-sageox-build-home.sh` runs
`pan skills pack add sageox --yes` with an empty `HOME` and fails if anything
lands outside `~/.overdeck/` or under `packs/` outside `sageox/`.

The **binding store** `~/.overdeck/packs/sageox/bindings/<project>/` holds the
untracked `.sageox/` files `ox init` wrote in `link`'s throwaway worktree
(`config.json` required, at most 50 files). `removePack('sageox')` keeps it. At
launch, `ensureSageoxPlaced` copies it into the git root's `.sageox/` and
writes the **marker** `.sageox/.overdeck-placed` (`{ version, projectKey,
files, placedAt }`); `removeSageoxPlacement` deletes only marker-listed
untracked files, then the marker. Both resolve every marker path inside
`.sageox/` before deleting, since the marker lives in the worktree.

The hide is one `sageox` owner block in the same exclude file Deft uses
(`worktree-exclude.ts`). A worktree has only one `core.excludesFile`, so the
two owners share it.

For Codex, `writeSageoxCodexHooks` writes `<codexHome>/hooks.json` and the
**Codex trust block** (`# overdeck:sageox-hooks:begin` …
`# overdeck:sageox-hooks:end`) at the end of `config.toml`, one
`[hooks.state."<realpath(codexHome)>/hooks.json:<event_snake>:0:0"]` table
with `trusted_hash` per event. The launch-settings step writes it after
`initCodexHome` and the pack block, so it survives both rewrites.

The merge guard runs in `evaluateIssueMergeGate` (for otherwise-ready PRs) and
in the forge-merge route, both through `evaluateRepoMergeGuards`. It is
server-reachable, so its git calls are async `execFile` with a 30 s timeout.
Fork contract and ledger: [docs/SAGEOX-FORK.md](SAGEOX-FORK.md). User guide:
`features/skill-packs.mdx`, "SageOx".

### Other files

`src/cli/commands/skills.ts`, `src/cli/commands/skills-deft.ts`, `src/cli/commands/skills-deft-pipeline.ts`,
`src/cli/commands/skills-sageox.ts`, `src/cli/commands/doctor-sageox.ts`,
`src/dashboard/server/routes/misc/skill-overrides.ts`,
`src/dashboard/server/routes/misc/skill-packs.ts` (`GET /api/skills/packs/available`,
`POST /api/skills/packs/preview`, `POST /api/skills/packs`; admin-only for remote credentials),
`src/dashboard/frontend/src/components/skills/SkillPacksSection.tsx`,
`src/dashboard/frontend/src/components/skills/AvailablePacksSection.tsx`,
`src/dashboard/frontend/src/components/skills/AddPacksDialog.tsx`,
`src/dashboard/frontend/src/components/skills/availablePacks.ts`,
`src/lib/sageox/`, `src/lib/deft/`.

## Data flow

1. `pan skills pack add <id> [url]` calls `fetchPackSource` and `resolveRef`
   (git; from the CLI or the dashboard's `POST /api/skills/packs/preview` and
   `POST /api/skills/packs`, which call `addPack` with a confirm that compares
   the previewed commit).
2. `extractCommit` extracts the trusted commit into
   `~/.overdeck/packs/<id>/<commit>/`, honoring the known pack's `pluginRoot`.
3. The adapter reads the manifest (`readPackManifest`).
4. For `gstack-runtime` only: `assertRenderable`, then a render preview.
5. For `sageox` only: `oxBuildPreview` adds the build to the preview.
6. The consent prompt asks to trust the commit (`--yes` is required without a
   TTY).
7. For `gstack-runtime` only: `renderRuntimePack` runs the fork's pack-mode
   setup. For `sageox` only: `buildPackOx` runs the build (`addPack` in
   `sources.ts`).
8. `writePackEntry` writes the registry entry.
9. At launch, the launcher runs the hidden `pan skills launch-settings` step.
10. It calls `loadSkillOverrideLayers` and `listPackCatalog`.
11. `resolveLaunchPackSelection` resolves each pack skill's on/off state and
    collects warnings.
12. `buildMount` builds the content-addressed mount.
13. Claude Code: `linkClaudeMount`, then the launch passes `--plugin-dir
    <launch link>`. Codex: `writeCodexPackBlock` writes the `overdeck-packs`
    local marketplace into the agent's `CODEX_HOME`.

### Update

`updatePack`: fetch; resolve the ref or `--ref`; extract; read the manifest;
diff against the trusted commit (added, removed and changed skills, new
capabilities); return without asking when the commit and ref are unchanged;
preview the render, browser and ox build; consent; render, build the browser
runtime when consent is recorded, build ox; `writePackEntry` with the new ref
and commit.

### Sync

`syncPack`: fetch; extract the trusted commit (never moves it); for
`gstack-runtime`, render, and build a missing browser runtime when consent is
recorded; for `sageox`, build `ox` without asking.

### Browser

`enablePackBrowser` / `disablePackBrowser`: a second consent; build into
`~/.overdeck/packs/gstack/browser`; record `browser: true`. Off clears it.

## Adapter contract

A `PackManifest` carries `skills`, `capabilities`, `license`, `pluginName`,
and an optional `excluded` list. `PackCapabilities` and `PackSkill` carry the
fields each adapter fills in — see their type definitions in `adapters.ts`.

- **`plain`** — scans `skills/`, or `KnownPack.skillsRoot` when the known pack
  sets one.
- **`claude-plugin`** — reads `.claude-plugin/plugin.json`.
- **`deft-readonly`** — reads `content/skills/deft-directive-<name>/`,
  filtered to the read-only allowlist `DEFT_READONLY_SKILLS`; its mount
  transform inserts the host notice into every mounted `SKILL.md`.
- **`npm-packages`** (PAN-7837): scans a snapshot of `skills/` folders that
  `snapshotPackageSkills` wrote where an extraction would sit, so mounts,
  toggles, catalogue and search need no special case. The 40-hex "commit" is
  `packagesHash`. The registry entry is `url: npm:<package or @scope/*>`,
  `ref: installed`, and `projects.<key>`, the hashes confirmed there, newest
  first, at most `MAX_CONFIRMED_HASHES`. There is no fetch: `sync` can only
  rebuild a snapshot from a project that still has that text installed.
- **`gstack-runtime`** — reads the manifest from the extraction
  (`packExtractDir`, in `listPackCatalog` and `addPack`); skills are
  classified by `GSTACK_SKILL_MAP`; only the mount reads the render
  (`resolveLaunchPackSelection` sets `root` to `packRenderDir` for
  `gstack-runtime`), and its mount transform applies there.

**Skill names with `::` (PAN-7837).** For `plain`, `claude-plugin` and
`npm-packages`, a frontmatter name that holds `::` becomes its last part, and the
skill is marked `renamed`. The mount transform `skill-name` then rewrites the
`name:` line of those skills and nothing else.

**Servers from the known-pack entry (PAN-7837).** `KnownPack.mcpServers` declares
servers whose maker names them only in prose. They land in
`manifest.mcpServers` like the ones below, with the same preview, consent and
name rules, for any adapter.

**Pack MCP servers from files (PAN-5165, `claude-plugin` only).** `readPackManifest` also
calls `readPackMcpServers(base, plugin)`: the source is `plugin.mcpServers` as
a string path (resolved through `toRepoRelative` against the plugin root),
else as an inline object (the servers map itself, or `{ mcpServers: {...} }`),
else `<plugin root>/.mcp.json` when it is a file. An entry applies only when
it is `type: "http"`, its `url` starts with `https://`, its name matches
`^[A-Za-z0-9_-]+$` and is not `overdeck`, its headers are all strings, and
neither the url nor a header contains `${`; anything else (a `stdio` or `sse`
entry, a bad name, an unresolved variable) is **not applied**. Applied
servers land in `manifest.mcpServers`. `capabilities.mcpServers` changes
meaning for `claude-plugin`: it is `true` when the pack **declares servers
Overdeck does not apply**, not merely when it declares any, so a pack whose
only MCP server is fully applied shows no `MCP servers` row under Not
applied. `mcpServerLabels(manifest)` renders each applied server as
`` MCP server <name> (<url>) `` for the add/update preview.

## `KnownPack` fields

| Field | Meaning | Packs that use it |
|---|---|---|
| `id` | The pack id | all known packs |
| `url` | Default repository url when none is passed | all known packs |
| `adapter` | Default adapter | all known packs |
| `skillsRoot` | Directory the `plain` adapter scans instead of `skills/`, relative to the plugin root | `sageox`, `stitch` |
| `pluginRoot` | Repo-relative directory holding the plugin (manifest, skills, agents, hooks, license); default the repo root | `pstack` |
| `ref` | Ref `pan skills pack add <id>` pins when `--ref` is omitted (a tag, branch, or 40-hex commit; `installed` for `npm-packages`) | `pstack`, `tstack`, `sageox`, `atlassian`, `vite`, `motion`, `stitch`, `tanstack` |
| `mountExtras` | Plugin-root-relative files or directories the mount copies next to `skills/` | `pstack` |
| `skillsExclude` | Plugin-root-relative dirs the skill scan skips entirely, before the `SKILL.md` check (PAN-5165) | `atlassian` (`skills/v1`) |
| `optIn` | Skill names that are opt-in: the pack toggle never turns them on | `mattpocock`, `sageox`, `pstack`, `tstack`, `atlassian`, `vite`, `motion`, `stitch` |
| `disclosure` | One-line statement of what leaves the machine, shown on the pack row | `sageox`, `gstack`, `atlassian`, the four video packs, the four frontend packs |
| `archivePaths` | Repo-relative paths `git archive` receives; extraction adds `CAPABILITY_PROBE_PATHS` and keeps only paths that exist at the commit. Never combined with `pluginRoot` (a test asserts it) | `hyperframes`, `openmontage`, `video-use`, `vite`, `motion`, `stitch` |
| `rootSkill` | `{ name, paths }`: a skill whose `SKILL.md` sits at the repo root; the manifest lists it first with `dir: '.'` and its `paths`, and the mount copies only those paths | `video-use` |
| `mountTransform` | Mount transform for a pack whose adapter has none (`'video-use'`: host notice and `requirements.txt`) | `video-use` |
| `mcpServers` | Remote https servers by name, `{ url, apiKey? }`. `apiKey` is a `PackApiKeySlot`: the name under `api_keys`, the header, a label and where a person gets a key (PAN-7837) | `motion`, `stitch` |
| `licenseNote` | Shown as the license when the pack holds no license file (PAN-7837) | `motion` |
| `displayName` | Human name shown on the pack row when it differs from the id; searched (PAN-6152) | all known packs |
| `author` | Who wrote the upstream skills; shown as `by <author>` on the pack row, searched, and accepted in place of the id by `add_skills` when it has no spaces (PAN-6152) | all known packs |
| `aliases` | Other names people search for; an alias without spaces is also accepted in place of the id. A test asserts no alias equals another pack's id or alias (PAN-6152) | all known packs |
| `summary` | One line of what the pack holds, shown on the pack row; display-only, never searched (PAN-6152) | all known packs |

`gstack` ignores the `optIn` field: `readPackManifest` takes its opt-ins from
`GSTACK_OPT_IN_SKILLS` and `GSTACK_BROWSER_OPT_IN_SKILLS` (`gstack.ts`)
instead.

## Adding a known pack

1. Add a `KNOWN_PACKS` entry in `adapters.ts`.
2. Choose an adapter.
3. Set `optIn` for every skill that writes files Overdeck owns, or reaches
   paid, cloud, or push actions. For `gstack`, opt-ins belong in
   `GSTACK_OPT_IN_SKILLS` / `GSTACK_BROWSER_OPT_IN_SKILLS` (`gstack.ts`), not
   in `optIn`.
4. Set `ref` only when a fixed commit is the right default.
5. Set `pluginRoot`, `skillsRoot`, or `mountExtras` as needed.
6. Add a `disclosure` if anything leaves the machine.
7. The dashboard lists the new pack under Available packs automatically.
   Decide whether it is dashboard-addable: it needs a default `ref` and no
   build step (`notAddableReason` in `known.ts`).
8. Add the id to the Known packs table in
   `sync-sources/skills/pan-skills/SKILL.md` (a test fails otherwise).
9. Add tests in `src/lib/skill-packs/__tests__/adapters.test.ts` and
   `sources.test.ts`.
10. Read every extracted file, and write the review in
   [research/frontend-skill-packs.md](research/frontend-skill-packs.md) or a page
   like it. Do the same before you move a pin.
11. Add a catalog row and a `### <pack>` section to
   [features/skill-packs.mdx](../features/skill-packs.mdx).
12. Add a row to the fork table if the pack comes from a fork.

## Writing a new adapter

1. Extend `PackAdapterId` in `adapters.ts`.
2. Extend the `ADAPTERS` list in `sources.ts` and the `--adapter` check in
   `src/cli/commands/skills.ts`.
3. Implement the manifest read in `adapters.ts`.
4. If the mount must change file contents, add a `MountTransform` in
   `mount.ts` and bump `MOUNT_FORMAT_VERSION`.
5. If the adapter runs code, follow the `render.ts`/`browser.ts` pattern:
   only CLI write paths render or build; a launch only checks readiness.
6. Add tests.

## Invariants

- A launch never touches the network (`launch.ts` header comment;
  `resolveLaunchPackSelection` reads the cache only).
- Mounts are content-addressed and immutable: `mountHash` in `mount.ts`
  names the mount, and building renames it into place.
- Mount contents are copies, never symlinks; the per-launch link is the only symlink.
- The render and the browser build write only under `~/.overdeck/packs/<id>/`;
  skills invoked later may write project `.gstack/`, `/tmp/browse-*` and bun's
  transpiler cache, as [features/skill-packs.mdx](../features/skill-packs.mdx)
  says.
- No repository can self-register a pack; the registry is written only by
  Overdeck's own pack-management functions in `sources.ts` (`addPack`,
  `updatePack`, `enablePackBrowser`, `disablePackBrowser`, `removePack`),
  never by anything a pack's own files can trigger.
- Removal under the agents dir goes through
  `src/lib/agents/state-dir-removal.ts` (`removeCodexPluginCaches`), enforced
  by `npm run lint:agent-dir-removal` (`scripts/guard-agent-dir-removal.sh`).
- `adapters.ts`, `sources.ts`, `mount.ts`, and `deft.ts` never import
  `src/lib/skill-overrides/` (see each file's header comment).
- Catalog and manifest reads never await one file at a time: each fs call queues on libuv's 4-thread pool, and the ~3,900-call serial chain took 66 s under synthetic pool saturation, matching a reported 37–77 s load (PAN-5238). Wrap leaf fs calls in the module's `limitFs`, never a function that itself calls it.
- `launcher-lines.ts` is a leaf module (imports nothing from
  `src/lib/skill-overrides/store.ts`), so `src/lib/launcher-generator.ts`
  never reaches the override store through it.
- A pack's MCP servers reach an agent only when the registry entry carries
  `mcp: true` (the operator confirmed a preview that listed them) and the
  pack is selected for that launch; a launch never asks or writes consent
  (PAN-5165 D-4).
- Name precedence for MCP servers at one launch is `overdeck`, then the
  launching role's own servers, then the project's `mcp_servers`, then pack
  servers in ascending pack id order; a later source's server with an
  already-claimed name is skipped with one warning (PAN-5165 D-6).
- Extraction never smudges Git LFS: the `git()` helper in `sources.ts` sets
  `GIT_LFS_SKIP_SMUDGE=1`, so pointer files stay pointers and the manifest
  counts them as `lfsObjects` (PAN-5464).
- A root skill's consumers follow its `paths`, never `.`: the manifest lists
  executables and LFS pointers under the paths, `updatePack` hashes each path,
  and the mount copies only the paths. Nothing passes `.` to `treeHash` or
  `listExecutables` (PAN-5464 D-8).
- **Confirmed text, not version (PAN-7837 D-12).** An npm package pack mounts only
  when the hash of the text installed in the launch's folder is one the project
  confirmed. The hash covers package name, path and bytes, not the version: the
  same text under a new version needs nothing, changed text needs a new
  confirmation. So an agent that edits `node_modules` cannot instruct a later
  agent, a reviewer included. The mount is built from the snapshot, never from
  `node_modules`.
- **A person confirms (PAN-7837 D-14).** The preview and add routes refuse every
  credential that is not a person's (`isPersonCredential`) for an
  `npm-packages` pack. This is the boundary. The CLI also refuses when
  `OVERDECK_AGENT_ID` or `OVERDECK_CONVERSATION` is set, which only prevents
  accidents: a shell that is not isolated can unset them.
- Only packages that a manifest of the project names are read, and only from a
  `node_modules` folder inside the project (PAN-7837 D-13).
- A pack's API key goes into a launch only as the declared header for the URL the
  known pack declares. No route, log line or preview returns it (PAN-7837 D-7).
- `atlassian.ts` is a leaf: it imports nothing from `skill-overrides/`,
  `projects/` or `mcp/` (its header comment), so `adapters.ts` can import it
  without creating a cycle.

## Hidden launch step

`pan skills launch-settings --harness <h> --cwd <dir> [--issue <id>]
[--conversation <tmuxSession>] [--codex-home <dir>] [--plugin-link <path>]
[--launch-record <path>]`,
registered in `registerSkillsCommands` (`skills.command('launch-settings'`)
and handled by `skillsLaunchSettingsCommand` in
`src/cli/commands/skills.ts`. The step exits 2 for any harness except
`claude-code` and `codex`. With `--launch-record` it writes the launch
record (see "Skills panel and launch record" below) after the packs step.

## Live apply (PAN-5465)

A running conversation can take new pack skills without a relaunch.
`POST /api/conversations/:name/skills` (and `POST /api/self/skills` for the
caller's own conversation) merge the request into the `/clear` chain head's
skill map and then apply it. The CLI (`pan skills add`), the MCP tool
`add_skills` and the dashboard's **Skills** panel all call these routes.

- `src/lib/overdeck/conversation-skill-apply.ts` validates the request, writes
  the map, and picks the path: `next-launch` for a stopped conversation,
  `needs-restart` / `restarted` (a resume apply) for Codex and for changes a
  hot apply cannot make, and a hot apply for a running Claude Code
  conversation. One apply runs at a time per terminal session.
- `src/lib/overdeck/conversation-skill-hot-apply.ts` runs the hot apply: it
  builds the new mount, re-points the plugin link, and delivers
  `/reload-plugins` through `deliverAgentMessage` (method `tmux`), after the
  permission-prompt and main-input-target checks the message path uses.
- **Empty mount (D-2).** `linkClaudeMount(link, null)` points the plugin link
  at the fixed `~/.overdeck/packs/mounts/empty/plugins/` instead of removing
  it, so every Claude Code launch passes `--plugin-dir <link>` and can reload
  into it later. `gcMounts` never removes `mounts/empty`.
- **Process-table check (D-3).** A conversation is hot-capable only when
  `ps -eo pid=,ppid=,args=` shows a process whose args contain
  `--plugin-dir <its link>`. Liveness is not enough: Herdr reports no runtime
  pid. A conversation that started before the empty mount existed answers
  `needs-restart` once.
- **Two-reload confirmation (D-5).** A `Reloaded:` line prints whether or not
  a new pack loaded, so an idle hot apply reloads twice: once with the old
  link (baseline skill count), then again after the re-point. The outcome is
  `hot` only when the count rose by exactly the mounted-skill delta, else
  `sent`. A mid-turn conversation gets `queued`, because Claude Code runs a
  queued slash command when the turn ends.
- **Launch-wired packs (D-8).** A change to `deft`, `sageox`, a
  `gstack-runtime` pack, or a pack in the selection's `mcp[]` needs
  launch-time settings, so it always answers `needs-restart`. So does any
  native skill name, because native skills are hidden through `--settings`.
- **Refresh apply (PAN-6152).** `{ "refresh": true }` alone (no `skills`,
  `packs` or `off`) runs the same paths with the row's existing skill map:
  the mount is re-resolved from the current global, project and issue
  settings, and the row is never written (D-2). When the rebuilt selection
  holds exactly the skills already mounted (`mountedMatchesSelection`), it
  answers the outcome `unchanged` without delivering `/reload-plugins`.
- **Running conversations (PAN-6152).**
  `GET /api/skills/running-conversations?project=<key>&issue=<id>`
  (`read:conversations`) lists active, non-superseded, live conversations in
  scope whose harness takes pack changes, each with `apply: "hot"` (Claude
  Code) or `"restart"` (Codex). The Skills page's live-load notice reads it
  after a pack save and sends a refresh to each `hot` conversation, at most
  three at a time; it never restarts one.

## Skills panel and launch record (PAN-6239)

The dashboard's **Skills** panel shows one session's effective skill set: every
native and pack skill with its value for the next launch, the level that
decided it, whether the running session has it loaded, and who can run it.

**Launch record.** Every managed Claude Code and Codex launch writes
`<OVERDECK_HOME>/launch/<launchKey>/launched-skills.json` (mode 0600), beside
`skill-packs` and `available-skills.md`. The launch key is the conversation's
tmux session or the agent id. The launcher empties the file first, then runs
`pan skills launch-settings --launch-record <path>`, so a failed step leaves
an empty file, which reads as "live state unknown", never the last launch's
record. Fields (`LaunchRecord` in `src/lib/skill-overrides/launch-record.ts`):

- `version: 1`, `harness`, `launchedAt`.
- `hidden`: every native skill name the launch hid, sorted.
- `hiddenBy`: the names in `hidden` that Deft (`deft`) or Semgrep
  (`semgrep`) hid on their own; a name an override also turned off is not in it.
- `packs`: pack id to the skill names loaded in the session.
- `pendingPacks`: pack id to the skill names a sent or queued reload would
  load, or `null`.

A failed record write prints `[launcher] WARNING: launch record not written`
and never fails the launch or changes the settings JSON. After a hot apply,
`recordHotApply` updates an existing record: only a `hot` outcome replaces
`packs` (and clears `pendingPacks`); `sent` and `queued` set `pendingPacks`,
which the panel shows as "Reload sent, not confirmed", never "Loaded".

**Read routes.** Both are read-only: they never build a mount, place SageOx
files, apply Deft or write a file.

- `GET /api/conversations/:name/skills` (`read:conversations`) answers
  `{ conversation, harness, running, skillOverrides, effective }` for the
  `/clear` chain head.
- `GET /api/agents/:id/skills` (`read:state`) answers
  `{ agent, issueId, role, harness, running, effective }`; 400 for an unsafe
  id, 404 for an unknown agent.

`effective` (`EffectiveSkillSet` in `effective-skills.ts`) is built from the
launcher's own resolution: native `on` comes from `listSkillStates`, pack `on`
is membership in `resolveLaunchPackSelection`'s selection. Each skill carries
`source`, `live`, `hiddenBy`, `userInvoked` (SKILL.md
`disable-model-invocation: true`) and `invocation` (`/name` and
`/pack:name` for Claude Code, `$name` and `$pack:name` for Codex). An agent
target also carries `inheritedOn`, the value without the issue level.
`changeTarget` names where a change goes: the conversation, the agent's
issue, or `null` for a harness that takes no skill settings. `skills` is
sorted by id only, and `packs` by id, so a skill keeps its row when its
value changes (PAN-6300).

**Live state.** `liveState` checks these rows top to bottom; the first match
wins. A pack is reloadable when the target is a Claude Code conversation and
the pack is not launch-wired (`isLaunchWiredPack`, the hot apply's rule).

| # | Condition | `live` |
|---|---|---|
| 1 | not running, on | `next-launch` |
| 2 | not running, off | `off` |
| 3 | running, harness takes no skill settings or no record | `unknown` |
| 4 | running, core skill | `loaded` |
| 5 | native, in `hiddenBy` | `hidden-at-launch` |
| 6 | native, in `hidden`, on | `loads-on-restart` |
| 7 | native, in `hidden`, off | `off` |
| 8 | native, on | `loaded` |
| 9 | native, off | `unloads-on-restart` |
| 10 | pack, `pendingPacks` set and it changes this skill | `reload-sent` |
| 11 | pack, loaded, on | `loaded` |
| 12 | pack, loaded, off | `unloads-on-reload` (reloadable) or `unloads-on-restart` |
| 13 | pack, not loaded, on | `loads-on-reload` (reloadable) or `loads-on-restart` |
| 14 | pack, not loaded, off | `off` |

The record says what the launch applied, not what Claude Code shows: a native
skill created on disk after the launch counts as loaded, and a reload the
operator types by hand is not seen until the next launch or confirmed hot
apply. A session launched before this change has no record and reads
`unknown`.

**Changes from the panel.** A conversation change is one
`POST /api/conversations/:name/skills` per click (`{ skills }`, `{ off }`,
`{ packs }`, `{ refresh: true }` for Apply now, plus `restart: true` for
Restart and load). An agent change writes the issue level with
`PUT /api/skills/overrides` (`enabled: null` when the new value equals
`inheritedOn`); every agent on the issue loads it at its next launch.

## Agent pack tools (PAN-5683)

`src/lib/mcp/tools-skill-packs.ts` exports `SKILL_PACK_TOOLS`, four tools that
each proxy one existing route:

| Tool | Route | Scope |
|---|---|---|
| `list_skill_packs` | `GET /api/skills/packs/available` | `read:state` |
| `preview_skill_pack` | `POST /api/skills/packs/preview` | `operate` |
| `add_skill_pack` | `POST /api/skills/packs` | `operate` |
| `set_skill_pack` | `PUT /api/skills/overrides` | `operate` |

`list_skill_packs` takes an optional `query` (PAN-6152) that it passes as
`GET /api/skills/packs/available?q=<query>`. With `q`, the route returns
only matching packs and groups, and each returned pack carries `skills`:
every cached skill id on a metadata match (id, name, author, alias), only
the matching ids on a skill name or description match, and `[]` for a pack
that is not added or not cached. Without `q` the response has no `skills`
key. A `q` longer than 200 characters answers 400.

`list_skill_packs` needs `read:state`, not `read:settings`: agent tokens never
hold `read:settings` (`AGENT_TOKEN_SCOPES`), so a `read:settings` row would
hide the tool from every agent. The listing carries the same class of data as
the other `read:state` reads — pack ids, public repo urls, refs and
disclosure text.

### Custom packs in the listing (PAN-6211)

`listAvailablePacks` (`src/lib/skill-packs/known.ts`), behind both
`list_skill_packs` and `GET /api/skills/packs/available`, returns every
known pack sorted by id, then every registered custom pack (an id outside
`KNOWN_PACKS`, added from any git url) sorted by id. Every pack carries
`known` (true for a `KNOWN_PACKS` id) and `commit` (the registry's trusted
commit when the pack is added, else `null`). A custom pack is always
`added: true`, `known: false`, with `url`, `ref`, `commit` and `adapter`
from its registry entry, `disclosure: null`, null or empty metadata,
`dashboardAddable: false`, `reason: 'needs-ref'` and
`addCommand: 'pan skills pack add <id> <url> --ref <ref>'`. The `?q=`
search runs over custom packs too, so `q=impeccable` returns `impeccable`
with its cached skill ids.

`preview_skill_pack` and `add_skill_pack` take known pack ids only;
`set_skill_pack` accepts any added pack, known or custom.

Both launch-context tools blocks (`src/lib/mcp/agent-instructions.ts`)
carry one line for a skill the operator names that is not in the agent's
skill list: the MCP block says to call `list_skill_packs` with the name
before saying it is unavailable and to load it with `add_skills`; the CLI
block says the same with `pan skills list` and
`pan skills add self --pack <id>`.

### Skills you can load (PAN-6211)

A managed Claude Code or Codex launch starts with a "Skills you can load"
block: the added packs whose skills this launch does not mount, with skill
names and short descriptions, so an agent finds a pack skill by name.

- **Who gets it.** Only local Claude Code and Codex launches, the ones that
  run `pan skills launch-settings`. Other harnesses, remote (Fly) launches
  and Claude launches with no launch key get no block and no file.
- **What it lists.** `resolveLaunchPackSelection`
  (`src/lib/skill-overrides/launch.ts`) returns `unloaded`: for each cached
  pack this launch may mount, the non-opt-in skills it does not mount.
  Opt-in skills never count, so a mounted pack is never listed. Uncached
  packs, packs in the launch's `exclude` set (SageOx with its wiring off)
  and `deft` on a Deft-pipeline issue are left out.
- **How it renders.** `renderUnloadedSkillsBlock`
  (`src/lib/skill-overrides/unloaded-skills.ts`, a leaf module) lists up to
  12 skills per pack; a pack with more lists none and points at
  `list_skill_packs`. Each description is capped at 120 characters and each
  name at 64. The whole block is capped at 4,000 characters; packs that do
  not fit are named on a final `More packs not listed` line. Pack text comes
  from third-party repos, so every name and description is sanitized: first
  line only, control characters and U+2028/U+2029 replaced by spaces,
  backticks replaced by `'`, whitespace collapsed.
- **Wording.** A conversation launch (`--conversation`) is told to load a
  pack with the `add_skills` tool or `pan skills add self --pack <pack>`.
  Other agents cannot load packs (`add_skills` answers 409
  `not-a-conversation`), so they are told to ask the operator; the pack
  loads at their next launch once it is turned on.
- **Where it is written.** The launch step writes the block atomically
  (temp file, mode 0600, rename): Claude Code to
  `<OVERDECK_HOME>/launch/<launchKey>/available-skills.md` beside the
  `skill-packs` plugin link, Codex to
  `$CODEX_HOME/overdeck-available-skills.md` with a leading blank line. A
  failed write is a warning; a failed pack step leaves the file empty.
- **Reset.** The generated launcher empties the file before the launch
  step runs, so a failed step never re-injects the previous launch's block.
- **Claude delivery.** The skill step runs before the context compose line.
  `prepareClaudeContext` (`src/lib/launcher-context.ts`) passes the file to
  the compose script as an optional `?`-prefixed argument, appended after the
  required sources; a missing, unreadable or blank optional file is
  skipped. It is never a required source, so the "Required launch context is
  unreadable" check and the context receipt never see it.
- **Codex delivery.** Exec, tui and work-tui launches append the file to the
  `developer_instructions=$(cat …)` list. App-server launches pass it to the
  host as `--optional-developer-instructions-file`;
  `readDeveloperInstructions` (`src/lib/codex/app-server-host-args.ts`)
  reads a missing optional file as empty.
- **Snapshot.** The block is rendered at launch. It is not refreshed after
  `add_skills` loads a pack in place; every relaunch (resume, restart, fork)
  rewrites it.

## Tests

| Part | Test file |
|---|---|
| Pack adapters, sources, browser sources, mount, render, browser, gstack, Deft, the `ox` build | `src/lib/skill-packs/__tests__/{adapters,sources,sources-browser,sources-sageox,mount,render,browser,gstack,deft,ox-build}.test.ts` |
| Skill override resolution, store, launch, pack MCP server resolution, conversation flags | `src/lib/skill-overrides/__tests__/{resolve,store,launch,launch-pack-mcp,conversation-flags}.test.ts` |
| CLI: skills, pack browser, SageOx doctor check, Atlassian MCP doctor check | `src/cli/commands/__tests__/{skills,skills-pack-browser,doctor-sageox,doctor-atlassian}.test.ts` |
| Frontend packs, npm packages (reading, hashing, add, update, confirmed text), pack API key | `src/lib/skill-packs/__tests__/{known-frontend,npm-packages,npm-pack,pack-api-key}.test.ts` |
| CLI: pack key, npm packages | `src/cli/commands/__tests__/{skills-pack-key,skills-packages}.test.ts` |
| Dashboard: pack key field, npm package section | `src/dashboard/frontend/src/components/skills/{PackApiKeyField,PackageSkillsSection}.test.tsx` |
| Known-pack listing and dashboard add core | `src/lib/skill-packs/__tests__/known.test.ts` |
| Pack search over the listing, custom packs included | `src/lib/skill-overrides/__tests__/pack-search.test.ts` |
| "Skills you can load" renderer: wording, caps, sanitizing | `src/lib/skill-overrides/__tests__/unloaded-skills.test.ts` |
| Claude launch delivery of the available-skills file (real bash) | `src/lib/__tests__/launcher-context.test.ts` |
| Codex delivery and the app-server host's optional instructions | `src/lib/__tests__/launcher-generator.test.ts`, `src/lib/codex/__tests__/app-server-host.test.ts` |
| Dashboard skill-overrides route | `src/dashboard/server/routes/__tests__/skill-overrides-route.test.ts` |
| Dashboard known-pack routes | `src/dashboard/server/routes/__tests__/skill-packs-route.test.ts` |
| Dashboard skill packs UI, add dialog | `src/dashboard/frontend/src/components/skills/{SkillPacksSection,AddPacksDialog}.test.tsx` |
| `pan-skills` skill names every known pack | `tests/unit/skills/pan-skills-skill.test.ts` |
| SageOx (binary, binding, placement, launch, Codex hooks, link, commit, merge guard, config, probe) | `src/lib/sageox/__tests__/*.test.ts` |
| Shared hide | `src/lib/git/__tests__/worktree-exclude.test.ts` |
| Repo merge guards | `src/lib/cloister/__tests__/repo-merge-guards.test.ts` |
| SageOx build with an empty `HOME` (operator script, needs Go and the network) | `scripts/check-sageox-build-home.sh` |
| Deft | `src/lib/deft/__tests__/*.test.ts` |
