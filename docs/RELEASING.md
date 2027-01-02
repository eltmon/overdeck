# Overdeck Release Guide

Overdeck ships from `main`, but `main` is the active development branch — not the stable channel by itself.

A release only happens when you intentionally cut and push a tag.

## Branch and channel policy

- Do day-to-day work on `main`
- Commit freely, including intermediate or in-progress commits
- Treat **tags** as the promotion point from active development to something publishable
- Do **not** use GitFlow or a long-lived `develop` branch for normal Overdeck work

## Release channels

### Stable

Use stable releases when Overdeck feels good enough to publish for normal installs.

- Tag format: `vX.Y.Z`
- npm dist-tag: `latest`
- GitHub Release: normal release
- Example: `v0.7.1`

### Canary

Use canary releases when you want an explicit prerelease track without changing the day-to-day workflow on `main`.

- Tag format: `vX.Y.Z-canary.N`
- npm dist-tag: `canary`
- GitHub Release: prerelease
- Example: `v0.8.0-canary.1`

## Versioning guidance

- **Patch** (`x.y.Z`) for bug fixes, polish, and small improvements
- **Minor** (`x.Y.z`) for meaningful new capabilities that remain backwards compatible
- **Canary** (`x.y.z-canary.N`) when you want early validation before blessing a stable tag

## Golden path

### 1. Check release readiness

```bash
pan release check
```

This verifies:
- you are on `main`
- the working tree is clean
- `bun install --force --frozen-lockfile` passes, so the build uses the versions of `bun.lock` (PAN-8143)
- `npm run build` passes
- a clean install of the packed package has no unlisted "deprecated" line and no unlisted critical or high finding ([the list](#the-clean-install-is-refused))
- CI on `main` is green for these files (PAN-7810)
- the release command is present in the built CLI
- the desktop app was built from these files on macOS, Windows and Linux, and the packed Mac app started
- the installed Windows app ran a conversation, built from these files (PAN-8242)

The test suite never runs on your computer: the green run of `ci.yml` on `main` is the proof. The newest finished run
decides, and a cancelled one is passed over. `pan release stable` and `pan release canary` stop before the build when it
is not green.

Neither this check nor the checks for the desktop build and the Windows trial ask for a new run when a later commit changes only `.pan`,
`.overdeck/memory`, `changelog.d` or `changelog.mdx`. The one list is `NEEDS_NO_NEW_RUN` in
`src/lib/release/desktop-build-check.ts`.

CI on `main` builds the desktop app only on Linux. So the check looks for a green run of the `desktop-build` workflow
that was started by hand. When there is none, it prints the files that changed since the last green build, starts one on
`main` and is red until the run is green, about 30 minutes later: then run the check again. The run builds without
signing, and publishes nothing. When the run is red, look at it first: a failed run is never started again by the check.
`pan release stable` and `pan release canary` make no tag without a green one (PAN-7790).

A green run also means that the Mac app was started once: the packed `Overdeck.app` opened a window with the dashboard
and quit without leaving a process of it (PAN-8390). The Windows and Linux apps are built, not started. A red step
"Start the packaged app" means that the app a release would publish does not do this: its `::error` line names the step,
and the artifact `mac-app-start-<attempt>` holds the app's log and a picture
([BUILD.md](BUILD.md#start-check-on-the-mac)). The release workflow runs the same step on the signed app before it
uploads anything, so a red start there stops the release with nothing published.

The Windows trial is asked for in the same way. The `windows-conversation` workflow runs for a pull request and on `main`
only when a file of the installer, the tools or the first conversation changed ([BUILD.md](BUILD.md#when-the-windows-and-desktop-workflows-run)),
so the check looks for a green run of these files that was started by hand. When there is none, it starts one on `main`
and is red until the run is green, about 35 minutes later. A failed run is never started again by the check: run it
again on GitHub ("Re-run failed jobs") when the cause was not the code. No tag is made without a green one.

### 2. Create the release commit and tag

Stable:

```bash
pan release stable
pan release stable --version 0.7.1
```

Canary:

```bash
pan release canary
pan release canary --version 0.8.0-canary.1
```

When `--version` is omitted, Overdeck infers the next version from `package.json`:
- stable: next patch release (for example `0.7.0` → `0.7.1`)
- canary: next canary release (for example `0.7.0` → `0.7.1-canary.1`, `0.7.1-canary.1` → `0.7.1-canary.2`)

This command:
- validates the version format
- reruns preflight checks, the desktop builds and the Windows trial first
- updates `package.json`
- creates a local commit
- creates an annotated local tag
- prints the push commands instead of pushing automatically

### 3. Push intentionally

Stable:

```bash
git push origin main
git push origin v0.7.1
```

Canary:

```bash
git push origin main
git push origin v0.8.0-canary.1
```

Pushing the tag triggers `.github/workflows/release.yml`.

## Drafting release notes

Use git history to draft notes:

```bash
pan release notes
pan release notes v0.7.0 HEAD
pan release notes v0.7.0 v0.7.1 --write .release/v0.7.1.md
```

The generated notes use a structured format:
- Summary
- Highlights
- Breaking changes
- Install
- Full changelog

`pan release stable` takes Highlights from the block that it folds into `changelog.mdx` in the same run, with links that
work on GitHub. The commit subjects are Highlights only for a version without entries and for a canary.

When you correct a published entry in `changelog.mdx`, merge it to `main` first. Then take it over to the GitHub release:

```bash
pan release notes --update v0.7.1
```

It replaces only the section Highlights, and it writes nothing when the text is the same.

## Update the public changelog

The public changelog is [`changelog.mdx`](../changelog.mdx) at the repo root, served by the Mintlify docs site at `/changelog` (the `Changelog` tab in `docs.json`). Each PR that changes something users notice adds its own entry file under [`changelog.d/`](../changelog.d/README.md) (format: `changelog.d/README.md`) instead of editing `changelog.mdx` directly, so two PRs in flight never conflict on the same lines.

On release day:

1. List the pending entries: `ls changelog.d`. Open each one and fix any wording you want to change, in a normal commit, before releasing. Write every currency dollar as `&#36;` (for example `&#36;2/M input`) and every `<` before a digit as `&lt;`: Mintlify renders paired `$` as math (even escaped as `\$` on a line that also has inline code), and strict MDX rejects a bare `<` before a digit. `npm run lint:docs` (part of `npm run lint` and CI) checks every entry file for both and fails on either.
2. Run `pan release stable --version X.Y.Z`. It folds the pending entries into one `<Update label="vX.Y.Z" description="YYYY-MM-DD">` block at the top of `changelog.mdx`, with sections in the order New, Improved, Fixed, and a compare link from the previous block's label to the new tag, then deletes the folded entry files in the release commit. It refuses to proceed, before the minutes-long preflight runs, on a malformed entry, a misnamed file in `changelog.d/`, or a leftover Upcoming/Unreleased block: move that block's bullets into entry files first. `pan release canary` never folds; `changelog.d/` and `changelog.mdx` are its own concern only on `stable`. On a retag whose `vX.Y.Z` block already exists in `changelog.mdx`, it leaves the entry files in place for the next release. With no entry files, `changelog.mdx` is unchanged and the release still proceeds.

   The same command runs `node integrations/shared/sync-core-pins.mjs` (PAN-5486) on both `stable` and `canary`, and commits what it changes in the release commit. The `@overdeck/core` pins under `integrations/` do not get the new version there: npm lists it about two hours later, and until then nobody could install a plugin that named it. The script asks npm and writes the newest published version that is not newer than `package.json` (PAN-8413), so the plugins keep a version that npm already has; usually the release commit changes no pin. Without an answer from npm the release stops. A failed release restores the pins with the version bumps. The pins move in their own commit, after [Verify a clean install](#verify-a-clean-install).
3. Push `main` and the tag. Mintlify redeploys from `main`.

## Adding a model that needs a newer Claude Code

New Claude models sometimes require a newer Claude Code CLI than operators
already have installed. When adding one:

1. Set `minClaudeCodeVersion` on the model's capability row in
   [`src/lib/model-capability-additions.ts`](../src/lib/model-capability-additions.ts)
   — the oldest Claude Code CLI (`X.Y.Z`) that recognizes the model. Leave it
   unset for a model with no documented requirement.
2. Add the model and its minimum to the table in
   [`configuration/harnesses.mdx`](../configuration/harnesses.mdx) under
   "Claude Code version requirements".
3. State the requirement in the model's changelog entry so operators upgrading
   Overdeck see it before the model fails to launch.

The launch gate (`prepareHarnessLaunch`, PAN-4359) reads `minClaudeCodeVersion`
directly — no other wiring is needed for the refusal or the dashboard banner
to pick up a new minimum.

## Verify a clean install

After npm lists the new version, run the advertised launch command with an empty cache and an empty global prefix. A global `@overdeck/core` on the release machine otherwise satisfies `npx` and hides a broken package:

```bash
node scripts/verify-clean-install.mjs X.Y.Z
```

It must print `✓ a clean install of @overdeck/core@X.Y.Z starts`. The script downloads about 2.2 GB into a temporary folder and removes that folder when it ends. Do not run the check by hand with `mktemp -d`: those folders stay on the disk (PAN-7178). v0.60.0–v0.62.0 failed this check with `Cannot read properties of null (reading 'edgesOut')`, because the runtime `dependencies` listed the test library `@effect/vitest`. If the check fails, ship a patch release the same day.

## Move the plugin pins

Only after the clean install check passed, which proves that npm lists the version and serves its tarball, move the plugins under `integrations/` to it:

```bash
node integrations/shared/sync-core-pins.mjs
git commit -m "chore: move the plugin pins to X.Y.Z" -- integrations
git push origin main
```

The script prints `core pins: N at X.Y.Z`. If it prints an older version, npm does not list the new one yet. A forgotten step does no harm: the plugins stay one version behind, and the next release moves them.

## Workflow behavior

The GitHub release workflow distinguishes stable vs canary tags.

### Stable tags

For tags like `v0.7.1` the workflow will:
- install dependencies and build the project
- upload the dashboard sourcemaps to PostHog
- run the full test suite and smoke-test the CLI
- pack `@overdeck/core` into one tarball (job `pack`)
- install that exact tarball on a bare macOS host and run the bare-host smoke (job `bare-host-macos`)
- build `@overdeck/desktop` and check it (no `onnxruntime`/`transformers` in `server/node_modules`, tarball at most 300 MB), then publish that tarball to npm `latest`, followed by `@overdeck/contracts`, `@overdeck/desktop`, `@overdeck/okf`, `@overdeck/timelapse` and `@overdeck/xbrief` (job `npm`, PAN-5424); the six publish steps publish without waiting, then one final step waits until npm makes every published version installable, so npm's reviews overlap (PAN-5595, PAN-6593). A failed publish of `@overdeck/okf`, `@overdeck/timelapse` or `@overdeck/xbrief` only warns: the wait and the GitHub Release go ahead, and the release notes list the package under "Not published to npm" (PAN-6997)
- build the Linux desktop app
- generate a structured release body from git history
- create a normal GitHub Release

### Canary tags

For tags like `v0.8.0-canary.1` the workflow runs the same steps, except that it publishes to npm with `--tag canary` and creates a GitHub prerelease.

If the macOS bare-host smoke fails, nothing is published and no GitHub Release is created. `npm` needs `bare-host-macos`, and the `release` job needs `npm`. A failure of `@overdeck/core`, `@overdeck/contracts` or `@overdeck/desktop` still fails the `npm` job, so no GitHub Release is created either (PAN-6997).

## Bare-host smoke (PAN-5176)

`scripts/bare-host-smoke.sh` installs `@overdeck/core` the way a user's machine gets it, on a host that has Node, git and the OS's own system directories, and none of `docker`, `tmux`, `systemctl`, `journalctl` or `brew` on `PATH`. CI runs it on every PR (`bare-host-linux`), on relevant PRs and every CI-triggering push to `main` (`bare-host-macos`), and the release runs it on the tarball it is about to publish.

It checks three things:

1. **`pan up --no-resume --no-open --detach`** exits 0, passes `/api/health`, and prints no line that shows it trying to install, or failing on, a tool the Herdr backend does not need.
2. **The idle dashboard** stays within its budget per 30 s window. On Linux the measure takes 5 back-to-back baseline windows and 5 idle windows and decides on `min(idle) - min(baseline)`. Besides random host PID bursts (the kernel's PID counter counts every process *and thread* on the whole runner), windows 2 and 4 are structurally high (the directly started dashboard's one-time post-boot probe sweeps and a **permanent periodic docker/git availability check every 60 s, forever**); windows 3 and 5 read about 26-45 new IDs once the Herdr session server runs, about 25 of which no traced call accounts for; window 1 is bimodal, either low or as high as windows 3 and 5 (PAN-5836). So the minimum, and never the elevated windows, decides: 5 windows (not 3) gives 3 candidates for the minimum instead of 2, which single-burst immunity needs (PAN-5361). On macOS it is the traced spawn cost over one window each side, unchanged: the `child_process` calls the dashboard makes, plus 5 for each call that fails to spawn, because macOS makes one try per `PATH` entry. The window is stamped in milliseconds, and its traced cost is counted half-open over exactly 30 000 ms from the window start, so a 15 s poller lands exactly two rounds in it (PAN-5763). A hosted macOS runner's own process churn moves the baseline by hundreds of PIDs per window, so the PID net is reported there but does not decide. A failed Linux check also names whether the excess is attributed to the dashboard's own process tree (a `/proc` heuristic: traced `child_process` calls plus live task growth, never the verdict itself) or is unaccounted for by the probes.
3. **No `spawn <tool> ENOENT` line repeats** in the logs.

**The wait for the start-up installations.** A dashboard that starts installs the tools it misses. When the idle dashboard answers `/api/health`, the smoke asks `GET /api/prereqs/installs` every second until no job is running or waiting and the start is decided; a failed job counts as ended. The 20 s settle time and the idle windows begin after that. The wait has a limit of 180 s (`INSTALLS_LIMIT_SECS`). At the limit the smoke measures nothing and ends as a setup error (exit 2), because a window with an installation in it says nothing about the idle cost; run the job again. A build without this report is measured at once. `startInstalls` in `result.json` holds the state and the time waited.

**PAN-8521.** The boot job that installs the tools looks for Node.js, Git and tmux, and one try did that up to three times: before it installed, while it installed, and after a lost connection. In macOS run 53255188299 that job lost the tmux download twice, so it made six such rounds, and the three rounds of the retry fell into the idle window (traced cost 33 against budget 30). One try now looks once, and the window begins only when the installations have ended; the budget stays 30.

Every child process runs under `env -i` with an isolated `HOME` and a fixed six-entry `PATH`: Node, Herdr, and the four system directories (on Linux, mirrors of them without the denied tools). The script never passes `CI`, so Herdr setup runs as it does on a user's host.

**Budgets.** `IDLE_BUDGET_MACOS=30`, set by the rule `max(10, min(30, 3 x highest sample))` and never above 30; that rule now applies to macOS only. `IDLE_BUDGET_LINUX=50` (PAN-5836, below). Calibration on 2026-11-13 (single-window measure): macOS traced cost 25 on six runs; Linux PID net 10, 5, 6 and 8 on four runs. The known-bad `@overdeck/core@0.81.0` scores a traced cost of 126 on the same macOS runner, and the `bare-host-macos-known-bad` CI job keeps checking that the smoke still fails it.

**Recalibration on 2026-11-15** for the min-of-5 Linux measure, against `@overdeck/core@0.86.0` (workflow run 43741946470): 20 plain Linux runs netted 5, 6, 7, 4, 6, 5, 6, 11, 5, 3, 4, 5, 4, 10, 5, 6, 9, 4, 6, 5 (highest 11), giving `max(10, min(30, 3 x 11)) = 30` — unchanged. A burst-injection replay over the same 20 runs (+20, +30 and +65 added to each single window in turn, either side, worst case per run) showed zero flips, confirming single-burst immunity. Two `--idle-spawner-ms 500` runs (the `bare-host-linux-spawner-canary` positive control) netted 66 and 66, both correctly failing and attributed to the dashboard tree; two `--idle-spawner-ms 2000` runs netted 19 and 18, both passing. The full table is in `.pan/drafts/pan-5361.md` under "Calibration evidence".

**PAN-5763 (2026-11-30).** PAN-5621's 30 s starvation poll read memory on every poll, even with an empty admission queue, which on macOS spawned `memory_pressure`, `vm_stat` and two `sysctl` calls and raised the idle traced cost from 25 to 29 (runs 45258137629 → 45261010705); the poll now reads memory only when the queue head could be starved. The idle window was stamped at second granularity and counted inclusively, so it was up to 32 s wide — wide enough for a 15 s memory reader to land a third round (run 46518596042 scored 33); the window is now stamped in milliseconds and its traced cost is capped to exactly 30 000 ms. The budget stays 30 (no recalibration; expected value 25).

**PAN-5836 (2026-12-02).** `bare-host-linux` on `main` failed a green run at `pid-net=31` against budget 30. 60 sampled `main` runs (2026-11-15..12-02) show the measure is bimodal, not noisy: 45 runs net 3-17 (low mode), 15 runs (25%) net 22-31 (high mode), because idle windows 3 and 5 carry the dashboard's own steady idle cost (about 26-45 new IDs once the Herdr session server runs, about 25 of them not accounted for by any traced call) once window 1 happens not to be the minimum. D14's rule sampled only the low mode. New rule, Linux only: `budget = floor5((highest single-burst fallback on main + lowest canary net) / 2)`, over at least 40 main runs and at least 2 canary runs, constrained to stay (a) above main's highest net (31), (b) above the highest single-burst fallback — the second-lowest idle window minus the lowest baseline, which bounds PAN-5361's one-burst immunity in high mode (39) — and (c) below the lowest `--idle-spawner-ms 500` canary net (62; also seen at 66, 66, 83). `floor5((39 + 62) / 2) = 50`. macOS is unchanged at 30. What budget 50 no longer catches (D3): a steady new idle cost of about +1 new ID/s (+30 per window) still passes in low mode. `IDLE_WATCH_LINUX=40` (just above the single-burst fallback) gives a CI-visible `::warning::` annotation for a passing net above 40, without changing the verdict — **a high-mode net above 40 is a finding; investigate untraced idle growth, do not raise the budget.** A Linux traced-cost assertion that would catch pollution at a lower, more stable threshold is filed as a follow-up: [#5865](https://github.com/eltmon/overdeck/issues/5865).

**Run it locally.** It refuses (exit 2) when any of ports 3010, 3011, 3012 or 8317 has a listener, because `pan up` and `pan down` stop whatever owns the dashboard ports. Stop your own dashboard first, then from the repo root:

```bash
mkdir -p .tmp/smoke && bash scripts/bare-host-smoke.sh --tarball ".tmp/smoke/$(npm pack --ignore-scripts --pack-destination .tmp/smoke | tail -1)" --work-dir "$PWD/.tmp/smoke/run1"
```

`--work-dir` must not exist or must be empty, and the script deletes nothing. A run on the Mac rig is optional; CI is the gate.

**Read `result.json`.** It is written to `--work-dir` (or `--out`) and uploaded as the job's logs artifact. `pass` is the verdict. `panUp.forbiddenToolLines` lists the offending `pan up` lines. `idle.rule` says which measure decided (`traced-cost` or `pid-net`), `idle.value` is the number compared with `idle.budget`, and `idle.spawns.top` names the programs the dashboard spawned in the idle window, with their failures. `startInstalls` is what the wait for the start-up installations found (`ended`, `limit` or `no-report`, with `waitedMs`), or null when the dashboard never answered. `setupError` is set when the run could not measure at all (exit 2). The script exits 0 on pass and 1 when a check failed.

## Publishing to npm

Six packages publish together, all public under the `@overdeck` scope:

| Package | What it is |
| --- | --- |
| `@overdeck/core` | The engine + the `overdeck` / `pan` CLI command |
| `@overdeck/contracts` | Shared types/contracts (bundled into `core`'s `dist`) |
| `@overdeck/desktop` | The Electron Command Deck app (`npx @overdeck/desktop`) |
| `@overdeck/okf` | The standalone wiki and OKF viewer (`npx @overdeck/okf <path>`) |
| `@overdeck/timelapse` | The Gource-style codebase timelapse player and its CLI (`npx @overdeck/timelapse build <repo> --out <dir>`) |
| `@overdeck/xbrief` | The xBRIEF plan viewer and editor (`npx @overdeck/xbrief view\|edit <file>`) |

The end-user launch command is **`npx @overdeck/core`** (or `npm i -g @overdeck/core` → `overdeck up`; `pan up` is the alias).

### How CI authenticates (steady state)

`.github/workflows/release.yml` publishes with **npm Trusted Publishing (OIDC)** — `npm publish --provenance --access public`, with **no `NODE_AUTH_TOKEN`**. The workflow's `id-token: write` permission lets npm verify the publisher against each package's trusted-publisher config (this repo + `release.yml`). Each publish step runs `scripts/npm-publish-retry-safe.sh --mode publish --state-dir "$RUNNER_TEMP/npm-publish-state"` (PAN-5595, PAN-6425, PAN-6593): it skips the publish if npm already lists the version, treats a `previously staged version` (E409) publish failure as already held rather than a failure, and records what it did for that package (unpublished, listed, staged, published or, for a `--secondary` package whose publish npm refused, failed) in `$RUNNER_TEMP/npm-publish-state`. `--secondary` (used only for `@overdeck/okf`, `@overdeck/timelapse` and `@overdeck/xbrief`) turns a publish failure into a warning instead of a job failure (PAN-6997): an auth error (`ENEEDAUTH`/`E401`/`E404`) records `failed`, any other error records `unconfirmed` unless npm's registry then lists the version. A final `--mode wait` step then polls every published package together for up to 75 minutes (150 checks, 30 s apart) until each both lists the version (`npm view <pkg>@<version> version dist.tarball --json`) and serves its tarball (an HTTP HEAD request to the `dist.tarball` URL succeeds), skipping any package its publish step recorded as unpublished. npm's automated review held a new version for about 30 minutes in v0.95.0 and v0.96.0, and about 56 minutes for `@overdeck/core@0.96.4` (run 49359371252); the tarball can also return 404 for a few minutes after `npm view` lists the version. The `npm` job's `timeout-minutes: 120` sits above that 75-minute window plus the build and publish time.

So once Trusted Publishing is configured per package, publishing is hands-off: `pan release stable` → push tag → CI publishes. No tokens, no OTP.

### One-time setup per new package (bootstrap)

Trusted Publishing can only be configured for a package that **already exists** on npm — a chicken-and-egg for a brand-new scope. Bootstrap each package once:

1. **Create the org/scope** (once for the whole scope): npmjs.com → Add Organization → `overdeck` → Free (unlimited public packages). This claims `@overdeck`.
2. **Cut the release** so the version + tag exist: `pan release stable --version X.Y.Z`, then `git push origin main` (**not** the tag yet).
3. **Bootstrap-publish each package once**, authenticated as an org member (see "Authenticating a manual publish" below). From a clean `main`:
   ```bash
   npm run build
   npm publish                               # @overdeck/core
   ( cd packages/contracts && npm publish )  # @overdeck/contracts
   ( cd apps/desktop && npm publish )        # @overdeck/desktop
   ( cd packages/okf && npm publish )         # @overdeck/okf (after `npm run build`)
   ( cd packages/timelapse && npm publish )   # @overdeck/timelapse (prepublishOnly builds and checks it)
   ( cd packages/xbrief && npm publish )      # @overdeck/xbrief (prepublishOnly builds and checks it)
   ```
   `publishConfig.access=public` is set on all six, so no `--access` flag is needed. Order doesn't matter — there are no runtime cross-deps between them.
4. **Configure Trusted Publishing** for each — npmjs.com → package → Settings → Trusted Publisher → GitHub Actions:
   - Organization/user: `eltmon`
   - Repository: `overdeck`
   - Workflow filename: `release.yml`
   - Check **Allow npm publish**. As observed on 2026-12-11, the form allows only `npm stage publish` by default, and `release.yml` runs `npm publish`.
   - A new Trusted Publisher shows **Pending validation**, and npm asks for one publish through it within 48 hours. Plan the next release tag inside that window.
5. First wait until `npm view <pkg>@X.Y.Z version` prints `X.Y.Z` for every package you bootstrapped; a manual publish also goes through npm's automated review (about 10 minutes for `@overdeck/okf@0.96.0`). **Push the tag** to produce the binaries + GitHub Release: `git push origin vX.Y.Z`. CI sees the versions already on npm, skips the publishes, and still builds the desktop binaries + GitHub Release.

`@overdeck/okf` was added after the first bootstrap (PAN-6403). While npm answers E404 for the package (it has never been published), the release workflow's okf publish step (`npm-publish-retry-safe.sh --mode publish --secondary --skip-unpublished`) prints a warning and skips it, and the final wait step skips it too; the other three packages publish as usual. The skip covers only that case: once the bootstrap publish exists, the step publishes every release. If its Trusted Publisher is missing, the publish fails with `ENEEDAUTH`, the job warns (it does not fail, because of `--secondary`), and the release goes ahead without it (see "A secondary package was not published" below).

`@overdeck/timelapse` was added after the first bootstrap (PAN-6672); it is skipped with a warning (`--secondary --skip-unpublished`) until the operator bootstraps it. The operator bootstraps it once: cut a release with `pan release stable --version X.Y.Z`, push `main` (not the tag), run `( cd packages/timelapse && npm publish )` authenticated as an org member (see "Authenticating a manual publish"), configure its Trusted Publisher as in step 4 (organization `eltmon`, repository `overdeck`, workflow `release.yml`, **Allow npm publish** checked), wait until `npm view @overdeck/timelapse@X.Y.Z version` prints `X.Y.Z`, then push the tag; from the next release CI publishes it with the others. The same consequence applies here too: a missing Trusted Publisher only warns and the release goes ahead without `@overdeck/timelapse`.

`@overdeck/xbrief` was added after the first bootstrap (PAN-6949) and follows the same rules as `@overdeck/timelapse`: skipped with a warning until the operator bootstraps it once with `( cd packages/xbrief && npm publish )` at the release commit, then saves its Trusted Publisher as in step 4. From the next release CI publishes it with provenance.

After step 4 the bootstrap is never repeated — all future releases use the steady-state flow above.

### Authenticating a manual publish

For the bootstrap (or an emergency manual publish), authenticate with a **Granular Access Token** — it bypasses the 2FA OTP prompt that blocks scripted publishes:

- npmjs.com → Access Tokens → Generate → **Granular Access Token**
- Short expiry; **Packages and scopes: Read and write** on scope `@overdeck`
- `npm config set //registry.npmjs.org/:_authToken=npm_xxxxx`
- **Revoke it after the bootstrap** — Trusted Publishing handles everything thereafter. (`npm config delete //registry.npmjs.org/:_authToken` clears the local copy.)

### Package hygiene the publish depends on

- **No `workspace:*` in runtime `dependencies`.** npm does not understand the `workspace:` protocol, so such a dep ships unresolvable and breaks `npm install` with `EUNSUPPORTEDPROTOCOL`. A workspace package that is *bundled* into a published package's `dist` (e.g. `@overdeck/contracts` is bundled into `@overdeck/core`) must stay in `devDependencies`, never `dependencies`.
- **`publishConfig.access: "public"`** on every publishable package — scoped packages default to restricted/private and the publish 402s otherwise.
- **The no-loss route matrix is a release gate.** Adding an HTTP route requires a matching entry in `tests/unit/lib/overdeck/no-loss-matrix.ts` (route + door/reason); CI — and therefore `pan release check` — is red until the route is registered.

## When to cut stable vs canary

Choose **stable** when:
- the current `main` snapshot is something you would recommend to normal users
- you want `npm install -g @overdeck/core` to pick it up by default

Choose **canary** when:
- you want testers to try a release candidate explicitly
- you want a publishable checkpoint without moving the stable channel yet
- you have meaningful new functionality but still want a prerelease buffer

## Troubleshooting

### `pan release check` fails on working tree cleanliness

Finish or revert the local changes first. Releases must start from a clean tree so the release commit and tag are deliberate.

### The build fails during preflight

Fix the underlying issue before releasing. Do not cut a tag around broken verification.

A red `Dependencies` line means that the install failed, so nothing was built. Either `package.json` and `bun.lock` do
not fit, or the registry did not answer.

### "Tests on CI" is red

- **`failure on main`**: open the run that it names. Repair `main`, or run the failed jobs again when the reason was outside the code. A green run of an older commit does not help.
- **`still running on main`**: wait for CI (`pan ci wait main`), then check again.
- **`CI has not run on main for these files`**: push `main` and wait for CI. When the commit is already on GitHub, its run was cancelled by a newer push: pull that one, or run the cancelled run again.
- **`GitHub did not say`**: check again when GitHub answers. No answer is never taken as green.

### Tag already exists

Choose the next version. Tags are immutable release identifiers.

### npm publish or GitHub Release fails after tag push

Inspect the run in GitHub Actions for `.github/workflows/release.yml`. The release tag remains the source of truth, so fix the workflow or package issue and then decide whether to publish a new tag.

### The npm job failed: "<pkg>@<version> is not visible on npm"

npm accepted the publish but has not made the version public. In v0.95.0 (run 48692253723) and v0.96.0 (run 48710315188) the cause was npm's **automated review**: the package's Versions tab, `https://www.npmjs.com/package/<pkg>?activeTab=versions`, showed the version as **Validating** ("Automated review hasn't finished. The version will remain unavailable until review completes."). While it validates, `npm view` finds nothing, the tarball URL returns 404, and `npm stage list` shows no entry. The review ends on its own, with no maintainer action; it took about 30 minutes for `@overdeck/core` and `@overdeck/desktop`, and about 56 minutes for `@overdeck/core@0.96.4` (run 49359371252). The job waits 75 minutes for all packages together, so this failure means a review took longer than that.

1. Open the Versions tab. If the version shows **Validating**, wait until `npm view <pkg>@<version> version` prints the version, then re-run the failed `npm` job (`gh run rerun <run-id> --failed`). On the re-run every publish step skips the versions npm already lists, publishes any it does not, and the wait step checks every package again.
2. If the Versions tab does not show it as Validating, check whether it is **staged** for a maintainer's approval (PAN-5595: `@overdeck/core@0.90.0`, run 44976899182, where a second publish failed with `E409 … Cannot publish over previously staged version`).

   CI cannot check or approve staging, because OIDC trust tokens cannot run `npm stage` subcommands.

   As an `@overdeck` maintainer (2FA, npm 11.15 or later), confirm and approve:

   ```bash
   npm login
   npx --yes npm@11 stage list @overdeck/core      # package name only; a version spec is a usage error
   npx --yes npm@11 stage view <stage-id>          # required: check the package name and exact version
   npx --yes npm@11 stage approve <stage-id>       # prompts for 2FA
   ```

   A package can have several staged versions. Approve only the stage id whose `stage view` output shows the package and exact version the job named. You can also approve under Staged Packages in your npmjs.com account settings.
3. If `stage list` shows no staged entry and the Versions tab shows no hold, approve nothing: check npm's status page and re-run the job once `npm view` prints the version.

Never publish the same version again, and never cut a new tag just to get around a held version.

### The npm job failed: "<pkg>@<version> is listed on npm, but its tarball did not download"

`npm view` can list a version a few minutes before npm serves its tarball (on 2026-12-11 `npm view @overdeck/okf@0.96.0 version` answered at 13:11 UTC and the tarball URL returned 404 until about 13:15 UTC). The script checks the tarball with an HTTP HEAD request and fails only if it never succeeds within the shared 75-minute wait. Wait until `curl --head --fail <tarball-url>` succeeds, then re-run the failed job. Do not publish again.

### A secondary package was not published

Symptoms: the `npm` job's step summary has a "npm packages not published" or "npm publishes not confirmed" section, a `::warning::` line names the package, and the GitHub Release notes have a "Not published to npm" or "npm publish not confirmed" section. This can only happen for `@overdeck/okf`, `@overdeck/timelapse` or `@overdeck/xbrief` (`--secondary`); a failure of `@overdeck/core`, `@overdeck/contracts` or `@overdeck/desktop` still fails the `npm` job, and no GitHub Release is created (PAN-6997).

The recovery branches on the entry's reason:

- **"is not on npm yet (its one-time bootstrap publish has not been done)"**: follow "One-time setup per new package" above. That manual bootstrap publish is the one exception to never publishing an existing package by hand. Then push nothing new: the next release publishes the package through CI.
- **"npm cannot confirm it is on npm"** (reported under "not confirmed"): open `https://www.npmjs.com/package/<pkg>?activeTab=versions`. If the version is listed, or shown as "Validating", npm already has it and nothing more is needed. Otherwise find and fix the cause, then use the re-run below — the wait step skips a version npm already lists, so re-running does no harm.
- **"npm refused the publish with ENEEDAUTH/E401/E404"** (reported under "was not published"):
  1. Save the Trusted Publisher at `https://www.npmjs.com/package/<pkg>/access` (organization `eltmon`, repository `overdeck`, workflow `release.yml`, **Allow npm publish** checked).
  2. Re-run the `npm` job: `gh run rerun <run-id> --job "$(gh run view <run-id> --json jobs --jq '.jobs[] | select(.name == "npm") | .databaseId')"`. `--failed` does nothing here: the `npm` job succeeded (it only warned), so there is no failed job to re-run. The re-run also re-runs the `release` job (`gh run rerun --job` re-runs "a specific job ID from a run, including dependencies"), which rewrites the release notes without the "not published" section and re-uploads the binaries.
  3. If the `release` job does not start after the re-run, run the same command with the `release` job's `databaseId` instead (`select(.name == "release")`).
  4. Never publish an existing package by hand to work around a missing Trusted Publisher. The only manual publish is the one-time bootstrap of a package npm has never seen.

### Manual `npm publish` returns `404 Not Found` on the `PUT`

This is npm's response (it returns 404 rather than 403 to avoid leaking scope existence) when the authenticated credential **cannot write to the `@overdeck` scope** — a read-capable token that lacks publish rights, an expired login, or no token at all. `npm whoami --registry https://registry.npmjs.org` returning `401` confirms it. Re-authenticate with a Granular Access Token that has **read and write** on `@overdeck` (see "Authenticating a manual publish").

### A CI publish fails for a brand-new package

A package npm has never seen fails `npm view <name> name` with `E404`; `--skip-unpublished` catches that and skips it with a warning (see "One-time setup per new package"). A package that already exists but has no Trusted Publisher fails the publish with `ENEEDAUTH` instead: for `@overdeck/core`, `@overdeck/contracts` or `@overdeck/desktop` that still fails the `npm` job; for `@overdeck/okf`, `@overdeck/timelapse` or `@overdeck/xbrief` (`--secondary`) it only warns (see "A secondary package was not published"). Either way, configure the Trusted Publisher once the package exists on npm.

### `npm install -g @overdeck/core` fails with `EUNSUPPORTEDPROTOCOL` / `workspace:`

A workspace package leaked into runtime `dependencies` as `workspace:*`. npm can't resolve that protocol. Move the offending dep to `devDependencies` (it's bundled into `dist` at build time) and cut a new patch release. See "Package hygiene the publish depends on".

### The release stopped at `bare-host-macos`

The macOS bare-host smoke failed on the tarball the release was about to publish, so nothing went to npm and no GitHub Release exists. Download the `bare-host-macos-release-logs` artifact from the run and read `result.json` (see "Bare-host smoke (PAN-5176)"): `panUp.forbiddenToolLines` for a `pan up` that needs a missing tool, `idle.spawns.top` for the program the idle dashboard spawns too often. Fix it on `main`, then cut the next version through `pan release stable`. Never publish by hand to get around the gate.

### The npm job stopped at "Build desktop package"

That step builds and size-checks `@overdeck/desktop` before anything is published (PAN-5424), so nothing went to npm and no GitHub Release exists. The step log shows one of two messages:
- "server/node_modules contains packages the desktop server must not ship": a bundled chunk now names the package (the output lists each offending path). If the server only loads it lazily and degrades without it, add it to `SERVER_SKIP_PACKAGES` in `apps/desktop/scripts/package-policy.mjs`; otherwise make it unreachable from the server's chunk graph.
- "tarball … MB … limit 300.0 MB": find the heavy dependency with `du -sh apps/desktop/server/node_modules/* | sort -h | tail`. npm itself cannot publish a tarball above roughly 402 MB (`ERR_STRING_TOO_LONG`), so 300 MB is a safety margin, not the hard limit.

Either way: fix it on `main`, then cut the next version through `pan release stable`.

### The clean install is refused

`scripts/clean-install-check.mjs` packs the package, installs it for real into an empty project and reads what npm says (PAN-7803). It runs in `pan release check`, and on CI on Linux and on a Mac when `package.json` or `bun.lock` changes. It refuses each `deprecated` line, each package that refuses the Node in use (`EBADENGINE`), and each critical or high finding of `npm audit` that is not on its list. It asks the registry the same about the packages that are built into `dist` ([docs/BUILD.md](BUILD.md), "Packages built into dist"), because `npm audit` does not see those. CI on Linux runs it a second time with Node 22.16.0, the lowest that `engines` promises, and there it also starts the installed package: the CLI, and the dashboard server until it shows its page (`--start`, only for CI). `overrides` in `package.json` do not help: they do not reach the person who installs the package.

With `--pack`, it also audits `bun.lock` with the same list (PAN-7804): the lock file holds the build tools and the versions that we bundle. Its lines come after the line `Clean install on Node ...` and end with `Lock file: ...`. For a finding there, `bun why <package>` shows what brings the package; [DEPENDENCIES.md](DEPENDENCIES.md) shows how to raise it without moving others.

1. Find what brings the package: `npm ls <package>` in a folder where `@overdeck/core` is installed.
2. Raise or replace that dependency, or move it to `devDependencies` when only the build needs it. A line that ends in "built in" is about a package in `dist`: raise it in `package.json` or `bun.lock` and build again.
3. An engine line: hold the package at a version that allows Node 22.16, or build it in, when it runs there. A higher minimum is the operator's decision.
4. When neither is possible now, check whether Overdeck reaches the flawed code, and close the way to it. Then add a row to `scripts/clean-install-exceptions.json`: `id` (`deprecated`, `engine`, or the GHSA id), `package`, `reason` and `date`. For a package that is built in, add `"bundled": true`. A row with `"lockOnly": true` is for a package that is in `bun.lock` and does not reach a user; it excuses nothing in the install or in `dist`. Add `"until": "<date>"` when the repair only has to become 7 days old: after that day the guard refuses the finding again.

A row that matches nothing any more is refused as `STALE`: take it out. "The clean install could not be measured" means that npm, Bun or the registry did not answer; run it again. To see what a published version prints: `node scripts/clean-install-check.mjs --version 0.102.0`.

### A file is missing in the package

The release packs `@overdeck/core` after the tests and stops when the tarball lacks one of the files in `scripts/package-files.mjs` (PAN-7828). CI does the same on a pull request that touches the build, and so does the clean install check. The build made the file, so look for a later step that removes it: `npm test` starts with `pretest`, which builds the CLI again and empties `dist/`. Put the folder on the list in `scripts/kept-dist.mjs`. To check a published version: `node scripts/clean-install-check.mjs --version X.Y.Z`.

When you add a build step that puts something new into the package, add one of its files to `REQUIRED` in `scripts/package-files.mjs`.

### CI is red on the no-loss matrix

A new HTTP route isn't registered in `tests/unit/lib/overdeck/no-loss-matrix.ts`. Add the route with a `door`/reason string that reflects which canonical door it uses (mirror the nearest sibling route), then re-run.
