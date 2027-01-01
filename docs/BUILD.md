# Build Pipeline

How Overdeck's TypeScript source is built into distributable artifacts.

## Build Commands

| Command | What it does |
|---------|-------------|
| `npm run build` | Full build: CLI + hook bundles (`dist/hooks/`) + dashboard (frontend + server); fails if a hook bundle is missing afterwards |
| `npm run build:cli` | CLI via tsdown → `dist/cli/index.js`, `dist/index.js` |
| `npm run build:contracts` | Contracts via tsdown → `packages/contracts/dist/` (ESM + CJS) |
| `npm run build:scripts` | Hook bundles via tsdown → `dist/hooks/{overdeck-hook.cjs,record-cost-event.js,semgrep-edit-hook.js,statusline.cjs}` (build output, not committed; see [Hook bundles](#hook-bundles-are-build-output)) |
| `npm run build:dashboard` | Dashboard frontend (Vite) + server (tsdown) |
| `npm run build:dashboard:frontend` | React frontend → `dist/dashboard/public/` |
| `npm run build:dashboard:server` | Effect server → `dist/dashboard/server.js` + copies prompt templates |
| `npm run dev` | Development mode via tsx watch (runs from source, no build needed) |
| `npm run lint:dist-externals` | Verify every bare import left external in `dist/` is a declared runtime dependency |
| `npm run lint:hook-bundles` | Build the hook bundles into a temp dir and fail if the build fails or a bundle imports a package (ESM or CommonJS), or if git tracks a `sync-sources/hooks/*.js` or `*.d.ts` |
| `npm run lint:changed` | ESLint on the `src/` files changed against `origin/main` (whole tree if an ESLint config changed), plus every `lint:*` step except `lint:effect-diagnostics`, `lint:skills` and `lint:slash-commands` |

Building needs Node 22.18 or newer (or 24.11 or newer on major 24): tsdown 0.23 reads its TypeScript configuration with Node itself. Running the packed package needs what `engines` in `package.json` promises, which is lower. `npm run build`, which `pan reload` runs, stops at once on a Node without type stripping and names the version (`scripts/check-build-node.mjs`).

## Running the CLI from a checkout

A source checkout has no npm-managed bin link for `pan`/`overdeck`, unlike an `npm install -g` install. `src/lib/pan-cli-shim.ts` (PAN-2630) renders an exec shim for both names into `~/.overdeck/cli-bin`, run as the generating process's own `node` by absolute path (never a `#!/usr/bin/env node` shebang, so it can't pick up a missing or stale `node` from PATH). Every non-remote launcher, `pan install`, `pan sync`, and `pan reload` activation (re)write it — the launcher at spawn time, so agents always run the same CLI build as the process that spawned them. Reload rewrites it to the activated generation because the shim is first on PATH (ahead of the npm-global link PAN-3538 repoints) and so shadows it — before PAN-5225 a reload left the shell `pan` on the previous generation until the next agent launch or `pan sync`.

For the operator's own shell (agents already get the shim from the launcher), `pan install`, `pan sync`, `pan up` and `pan serve` also call `ensurePanOnShellPath()` (`src/lib/pan-shell-path.ts`, PAN-7056): when nothing persistent on PATH resolves `pan`, it appends a guarded PATH line for the shim directory to the shell's own startup file (`~/.zshenv` for zsh; `~/.bashrc` plus `~/.bash_profile`/`~/.bash_login`/`~/.profile` for bash; `~/.config/fish/conf.d/overdeck.fish` for fish), with the shim directory last on PATH so an `npm install -g` or `npm link` keeps priority. It writes nothing and prints nothing on Windows or once any mention of `/cli-bin` (active or commented) already exists in a searched file. It also writes nothing under `sudo`, for a non-default `OVERDECK_HOME`, for an unrecognized shell, or when the append itself fails — those cases print the reason and the line to add by hand instead.

## Shared hook scripts (~/.overdeck/bin)

Four writers copy hook scripts into `~/.overdeck/bin/`, the directory every Claude Code session on the host runs its hook scripts from: `pan sync`; `pan install` (and `pan admin hooks install`); the launch-time provisioning that runs before every Claude Code agent launch and at desktop boot; and `scripts/postinstall.mjs` on `bun install`/`npm install`. Every writer replaces each script atomically — a temp file in the same directory, then a rename over the target — so a hook that runs during a write reads the whole old script or the whole new one, never a half-written file (PAN-6029). The four hook bundles come from `<packageRoot>/dist/hooks/` (`BUILT_HOOKS_DIR`); the two other files, `agent-isolation-guard` and `codex-notify-hook`, come from `sync-sources/hooks/`.

### One program for all Claude Code hooks

`overdeck-hook.cjs` (`sync-sources/hooks/overdeck-hook.ts`, PAN-8130) answers every hook event of Claude Code. Its one argument is the event, and `sync-sources/hooks/events/` holds one file for each. `~/.claude/settings.json` has one entry for each of the 11 events, with the matcher `.*`. The entry names the Node that `resolveHookNode` (`src/lib/hook-node.ts`) found, and takes `node` from `PATH` when that file is gone; `pan doctor` then says so under Deployed Hooks. On Windows the entry names Node in `command` and the program in `args`, because there no shell runs it. The program needs no other program: no bash, no `jq`, no `curl`. Whatever goes wrong in it, it ends with exit 0 and prints nothing, so a broken hook never blocks a tool call.

`provisionClaudeHooks` (`src/lib/claude-hooks-provision.ts`) moves an older installation over in an order that is safe while sessions run: copy the files, check that the program is there, write the settings once with a backup, remove the old entries from the settings files in the checkouts, and only then delete the old bash hooks (`RETIRED_SHELL_HOOKS`). Claude Code reads its settings again while it runs, so a session changes to the new entry at its next event. When a step fails, the old files stay, and the next `pan sync` or launch tries again.

`node scripts/run-hook-fixtures.mjs` runs the built programs with recorded inputs, and `node scripts/measure-hook-time.mjs` measures the time that the hooks add to one Bash call.

`scripts/postinstall.mjs` writes the shared hooks only from the primary checkout, a `pan reload` generation, a linked worktree on `main`, or an installed npm package. In a feature workspace (`workspaces/feature-*`), a `.swarm` worktree, or any other linked worktree not on `main`, it prints one `left ~/.overdeck/bin unchanged` line and writes nothing, so an unmerged branch's edited hook *scripts* (`sync-sources/hooks/*`) never replace the shared ones. This guard only covers which hook scripts land in `~/.overdeck/bin`: it does not sandbox the install itself. The verification gate's `bun install` still runs that branch's own `scripts/postinstall.mjs`, `package.json`, and other install-time code unsandboxed, so a branch that edits the installer, `package.json`, or a dependency's install script is not contained by this check. Sandboxing install-time code at the verification gate is tracked in [#6004](https://github.com/eltmon/overdeck/issues/6004).

## Build Gates

### Packages bundled into the CLI

`tsdown.config.ts` leaves packages from `dependencies` outside `dist/`, except the few in `SLOW_TO_LOAD`: `drizzle-orm`, `@anthropic-ai/sdk` and `yaml` (PAN-7191). Node parses the `exports` map of a package again for each file it loads from it, and the one of `drizzle-orm` has 130 KB. Bundle them for JavaScript only: the rule skips imports from `.d.ts` files, because the declaration build runs out of memory when it has to inline a large package's types. To see what a command loads, use `strace -f -e trace=openat node dist/cli/index.js <command> --help` or `node --cpu-prof`.

### Packages built into dist

`effect`, `@effect/platform-*` and `posthog-node` are `devDependencies`, and the build takes them into `dist` (PAN-7824). As `dependencies` they made npm print an `EBADENGINE` warning on Node 22.16 to 22.22.1, which we support: `@effect/platform-node` asks for Node 22.19 and brings `undici` 8, and `posthog-node` itself asks for more. Built in, only the parts we use are there, and `undici` 8 is not among them. `redis` is the required peer of `@effect/platform-node`, and Bun does not install peers by itself here (`bunfig.toml`), so it is a `devDependency` too (PAN-4551). Only the main file of `@effect/platform-node` and `NodeRedis` import it. Import its other modules by their own path, never the main file, and `redis` stays out of `dist`. `BUILT_IN` in `scripts/bundled-packages.mjs` is the list for both bundler configs. The type declarations still refer to these packages; `dist/index.d.ts` is no supported API.

The bundler writes a `// node_modules/.bun/<name>@<version>/…` comment where the code of a file that it takes in starts (in `dist/dashboard` with `../` before it, and with `/` on Windows too). `scripts/bundled-packages.mjs` reads these lines, so the packed files say what they hold. It writes none for some files, such as a CommonJS package that it merges into its only importer, so a package that is built in only that way is missing from the list ([#8070](https://github.com/eltmon/overdeck/issues/8070)). Three checks use it:

- **One effect in each bundle.** Two copies in one process do not know each other's services. The server and its helpers load only from `dist/dashboard`, everything else only from the rest of `dist`. The build and the clean-install check fail when one of the two has another number of copies, or loads a file of the other.
- **Licences.** The build writes `dist/THIRD-PARTY-LICENSES.txt` with the licence text of each package that is built in. For a package without a licence file it takes the text from `licenses/<licence>.txt`, and it fails when that is not there either. The minified page (`dist/dashboard/public`) has no such lines and is not covered.
- **Known flaws.** `scripts/bundle-audit.mjs`, part of the clean-install check: see [docs/RELEASING.md](RELEASING.md), "The clean install is refused".

`scripts/check-effect-versions.mjs` (`npm run lint:effect`) refuses `effect`, an `@effect/*` package or `redis` in `dependencies`, and `lint:dist-externals` refuses an import of them that is left in `dist`.

### Hook bundles are build output

`overdeck-hook.cjs`, `record-cost-event.js`, `semgrep-edit-hook.js` and `statusline.cjs` are tsdown bundles of `sync-sources/hooks/*.ts`. Each inlines a large slice of `src/lib` (`record-cost-event.js` carries the pricing table and the `cost_events` insert path) and every npm package it uses, because it runs from `~/.overdeck/bin/`, where no `node_modules` exist. Since [PAN-6079](https://github.com/eltmon/overdeck/issues/6079) they are build output: `npm run build` runs `npm run build:scripts` after `build:cli`, which empties `dist/hooks/` and writes the four bundles there, and the build fails if any of them is missing. `build:cli` empties `dist/`, and it also runs alone (`npm test` starts with it), so `scripts/kept-dist.mjs` moves what other steps put there aside and back: `dist/dashboard`, `dist/okf-viewer` and `dist/hooks`. A step that writes a folder of its own into `dist/` belongs on that list; without it a release packed a `dist/` without the bundles from 0.97.0 to 0.102.0 ([PAN-7828](https://github.com/eltmon/overdeck/issues/7828)). Nothing under `sync-sources/hooks/` is generated or committed, and `.gitignore` ignores `sync-sources/hooks/*.js` and `*.d.ts`.

The bundles live in `dist/hooks/` because `dist/` is already gitignored, already in the npm package's `files`, and already copied into the primary checkout on every `pan reload` activation. Every writer takes them from `BUILT_HOOKS_DIR`, never from `SYNC_SOURCES.hooks`: in a `pan reload` generation, sync sources point at the primary checkout, which is not built, while the generation's own `dist/hooks/` is the build of the code that is running.

| Writer ↓ / install → | Primary checkout | `pan reload` generation | npm package | Packaged desktop app | Unbuilt checkout (tests, `npm run dev`) |
| --- | --- | --- | --- | --- | --- |
| `pan sync` | `<checkout>/dist/hooks/` (written by `npm run build`, or copied in by reload activation) | `<generation>/dist/hooks/` | `<pkg>/dist/hooks/` (built by `prepublishOnly`) | `resources/dist/hooks/` (staged by `prepare-server-resources.mjs`) | missing: skipped, warned, deployed copy kept |
| Launch-time provisioning | same | same | same | same | same rule |
| `pan install` | same | same | same | n/a (desktop never runs it) | missing: warned, deployed copy kept |
| `scripts/postinstall.mjs` | never copies bundles | same | `<pkg>/dist/hooks/` | n/a | never copies bundles |

A bundle missing from `dist/hooks/` never removes a deployed copy, and it fails a writer only when it is `overdeck-hook.cjs` and no copy of it is deployed: the settings must not name a file that does not exist. `pan sync`, provisioning and `pan install` skip it, leave `~/.overdeck/bin/<name>` as it is, and report it; `pan doctor` warns about it under Deployed Hooks. This keeps an unbuilt checkout from deleting the live cost hook.

`npm run lint:hook-bundles` (`scripts/check-hook-bundles.mjs`, part of `npm run lint` and `npm run lint:changed`, and so of CI's lint job) builds the hooks into a temp directory. It fails when the build fails, emits no bundle, or a bundle keeps a package import (an ESM `import` or a CommonJS `require`/`__require` tsdown could not inline). It also fails when git tracks a `sync-sources/hooks/*.js` or `*.d.ts`: if a merge or `pan sync-main` brings a committed bundle back (for example by resolving a modify/delete conflict in its favour), `git rm` it.

**Deploy order after PAN-6079 merges:** run `pan reload` before `pan sync`. A `pan` binary from before the merge, run against a checkout that has pulled the deletion, finds no bundles in `sync-sources/hooks/` and prunes them from the bin dir. The reconciler imports any cost rows the hook missed, and the first `pan reload` restores the bundles: provisioning recopies them before the next Claude Code launch, and so does the next `pan sync`.

**Deploy order after PAN-8130 merges:** merge when no other approval runs, then run `pan reload --green`. Do it before anything pulls the primary checkout. The dashboard that still runs copies hooks from there with the old list; after a pull it finds no bash hooks and deletes the deployed ones, so running sessions ask for each tool and Claude Code launches are refused until the reload, which repairs all of it. An approval of another issue pulls the checkout too, so this order makes the window short and does not close it. npm and desktop installations are not affected.

Why it exists: the committed cost hook bundle went stale for 2.5 months, so it never wrote Claude Code costs to `cost_events` ([PAN-5879](https://github.com/eltmon/overdeck/issues/5879)) and priced Fable 5.1 and 5.2 as Fable 5 ([PAN-5104](https://github.com/eltmon/overdeck/issues/5104)); the freshness check that followed then failed every later PR whenever two merges each rebuilt against their own base.


### Externalized imports must be declared dependencies (PAN-3209)

The bundlers leave some packages **external** — the emitted chunk keeps a bare
`import chalk from "chalk"` and Node resolves it from
`node_modules` at import time. If that package is missing from `dependencies`,
the build still succeeds and the failure only appears when someone installs or
`npm link`s the result:

```
Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'chalk'
    imported from .../dist/review-status-8rqOvGJV.js
```

That shipped once (PAN-3209), with `posthog-node` while it was still external: the
import landed before the `dependencies` entry, and `npx @overdeck/core` crashed at startup off a linked
checkout. `scripts/lint-dist-externals.mjs` closes it. It runs as the **last
step of `npm run build`** (from `scripts/build-post-cli.mjs`, after every bundle
is on disk) and is also available standalone as `npm run lint:dist-externals`.
CI runs `npm run build`, so a `dist/` importing an undeclared external cannot be
published or linked.

The same script enforces the other half of the contract: a declaration only
helps if a consumer can resolve it. `@overdeck/core` 0.46.0 and 0.47.0 declared
`"effect-acp": "workspace:*"` in `dependencies` — a Bun/pnpm workspace protocol
npm cannot resolve from a registry tarball — so `npm install @overdeck/core`
failed outright with `EUNSUPPORTEDPROTOCOL` for every user, and
`dist/acp-host.js` externally imported that same unpublished package. The guard
now rejects `workspace:`, `catalog:`, `link:`, `file:`, and `portal:` specs in
`dependencies`, `optionalDependencies`, and `peerDependencies`. devDependencies
may use them freely, since a consumer never installs those — an unpublished
workspace package belongs there, bundled into `dist` via `deps.alwaysBundle` in
`tsdown.config.ts` rather than left external.

What it checks:

- Every `dist/**/*.js` except `dist/dashboard/public/**` — that is Vite's browser
  output, resolved by the browser from the bundle rather than by Node.
- ES module syntax only (static `import` / `export … from`, and dynamic
  `import()`) — exactly what Node resolves in this ESM package. AMD/UMD
  `define([…])` arrays and the bundler's `__require` shim inside inlined
  third-party code are ignored; Node never resolves those. The deploy-time
  boot preflight (`src/lib/bundle-imports.ts`) applies the same rule at
  runtime using es-module-lexer, which is inlined via `deps.alwaysBundle` and
  is therefore a devDependency (PAN-4541).
- A specifier's package must appear in `dependencies`, `optionalDependencies`,
  or `peerDependencies`. A **devDependency does not count** — a published
  install has none, which is how both PAN-3209 and PAN-1562 shipped broken.

When it fails, the usual fix is adding the package to `dependencies` and running
`bun install`. If the import is genuinely optional and its call site degrades
gracefully without the package, add it to
`scripts/dist-externals-allowlist.txt` as `<package>  # <ISSUE-REF> <why it is
safe>` — the issue reference is mandatory, and an allowlist entry that no bundle
imports anymore is itself a failure, so the list cannot rot.

## Dependency installs in CI (PAN-7089)

Every GitHub Actions workflow that installs dependencies calls
`node scripts/ci/install-deps.mjs bun` (or `npm` for the one job that runs
`npm ci`, `integrations` in `ci.yml`) instead of the installer directly. The
script makes at most 3 attempts, waiting 10 s then 30 s between them, so a
few seconds of registry trouble (an npm or bun 403, as on `main` on
2026-12-23) does not fail the job.

The script classifies a failure from the installer's output text, never its
exit code: bun exits 127 for a 403 download failure and for an integrity
error alike, because it still runs the `prepare` lifecycle script after a
failed download. A lockfile error (bun's "lockfile is frozen" or "failed to
parse lockfile", npm's `EUSAGE`) or an integrity error (bun's "Integrity
check failed", npm's `EINTEGRITY`) ends the step at once, on the attempt
that shows it — retrying would not help, and masking it would let a real
lockfile drift through.

Bun exits 0 and leaves an optional package out of `node_modules` when only
its download fails (for example `sqlite-vec-linux-x64`, matched as a
`warn: GET <url> - <code>` line, any 4xx or 5xx code). The script treats that as a
failed attempt and retries it; if the third attempt also skips the
package, the step exits 1, because a job that needs it (a test, a release
build) must not run on an incomplete install even though bun itself
reported success.

Each retry logs a `::warning title=Install retried::` annotation naming the
attempt and the installer's first error line; a step that exhausts all 3
attempts logs `::error title=Install failed::` instead, with the same
detail. Both show on the GitHub Actions run page.

`npm` mode runs on Linux and macOS only: `npm` is `npm.cmd` on Windows,
which Node's `spawn` cannot start without a shell, and no Windows job needs
`npm ci`. `tests/unit/scripts/workflow-installs.test.ts` fails if any
`.github/**` workflow calls `bun install`, `bun i`, `bun ci` or `npm ci`
directly instead of going through the script.

## Downloads and checkouts in CI (PAN-7556)

A tool that a CI step downloads comes from the Actions cache first, is tried
again with a pause, and is checked before it runs. Two repository actions do
this. Use them after the checkout; Chromium also needs the dependency install.

- `./.github/actions/ripgrep` installs the pinned ripgrep. The archive comes
  from the cache or from the GitHub release (5 tries, 10 s apart), and its
  sha256 is checked in both cases. An archive with another hash is deleted and
  the step fails.
- `./.github/actions/chromium` installs the Chromium of the workspace's
  Playwright version (3 tries, 10 s apart; Playwright skips the download when
  the cache has it) and starts it once. It asks apt for libraries only when
  Chromium does not start. `working-directory` and `package` name the folder
  and the Playwright package that count.

**Checkouts.** Every `actions/checkout` step has three values:

```yaml
timeout-minutes: 6
env:
  GIT_HTTP_LOW_SPEED_LIMIT: 1000000
  GIT_HTTP_LOW_SPEED_TIME: 60
```

With the two git variables, git ends a fetch that stays under 1 MB per second
for 60 s (`Operation too slow`), and the action tries it again, at most 3 times
in all. This also ends a connection to GitHub that died without a word, for
which Linux waits about 15 minutes.

The limit lies between two bounds (measured on 2026-12-27):

- Below it a fetch cannot finish. The pack of a `fetch-depth: 1` checkout is 391
  MB, and the step has 6 minutes (360 s), so it needs 1.09 MB per second. A new
  try is the better chance.
- Above it healthy checkouts live. The slowest of 115 took 64.7 s, an average of
  6 MB per second.

Raise the limit when the pack grows: the pack size divided by 360 s, rounded
down. This command prints the pack size in bytes:

```bash
git ls-tree -r HEAD | awk '$2=="blob"{print $3}' | git cat-file --batch-check='%(objectsize:disk)' | awk '{s+=$1} END {print s}'
```

Git's limit does not cover a TLS handshake without an answer. Curl ends it after
300 s, and git exits with `SSL connection timeout`. What is left of the 6 minutes
is one short second try.

The variables stand on the step, so git calls inside tests do not change. In a
workflow with several plain checkouts the first one is `&checkout` and the
others are `*checkout`. If a checkout of the full history reports `Operation too
slow`, raise the time on that step only. The same test checks these values.

**The setup line.** Every job of a workflow that runs on the head of a pull
request, and that checks out the repository or downloads an artifact, has a step
named `setup failed: network` directly after its last setup step. Such a
workflow has a `pull_request` trigger, or a `push` trigger that reaches feature
branches. The step runs only when a setup step failed, and
its error begins with `setup failed: network`. Overdeck runs such a job again
once, when its log names a network error too
([PIPELINE-GATES.md](PIPELINE-GATES.md), "CI failure feedback"). Therefore:

- Only setup steps may stand before the line: checkout, the setup actions,
  `cache`, `paths-filter`, artifact downloads, the actions in
  `.github/actions/`, and the installs. A test, build or lint step stands behind
  it, so a red test never prints it.
- A setup step that fails for another reason writes `SETUP_FAULT=<word>` to
  `$GITHUB_ENV`, and the line is skipped. The words are `install`
  (`install-deps.mjs`: a lockfile or integrity error, a 404, or no network error
  in the output of the last attempt), `checksum`, `chromium`, `unpack`, `pack`
  and `needs`.
- A step that runs in spite of an earlier failure (`!cancelled()`) must not run
  after a failed setup. See `test-browser`.
- A step that only collects the results of other jobs is named `The jobs it needs
  passed` and prints `<job>: <result>` for each.

Gradle and Robolectric in `mobile-android` need the synced app, so they run
after the line; they have their own cache and second try. `tests/unit/ci-workflow.test.ts`
holds these rules.

**Raise the ripgrep version.** Change the defaults of `version` and `sha256` in
`.github/actions/ripgrep/action.yml` in the same commit. The release publishes
the hash next to the archive:

```bash
curl -fsSL https://github.com/BurntSushi/ripgrep/releases/download/<version>/ripgrep-<version>-x86_64-unknown-linux-musl.tar.gz.sha256
```

Both are part of the cache key, so the next run downloads the new archive.

**Raise the Bun version.** Change `.bun-version`; it holds one exact version,
and every `oven-sh/setup-bun` reads it (`bun-version-file: .bun-version`). With
an exact version the action takes Bun from its cache. With `latest` it uses no
cache and asks the GitHub API for the list of tags in every job. A pull request
that changes the file runs every workflow that uses Bun and runs on pull
requests.

`tests/unit/scripts/workflow-downloads.test.ts` reads the `run:` text of every
workflow and action, and fails for any other `curl`, `wget`,
`Invoke-WebRequest`, `gh release download`, `playwright install`, `pip install`,
`npm install` or `apt-get install`. The message names the file, the job and the
line. A download that cannot follow the rule needs a row with its reason in the
test's `EXCEPTIONS`. These are the exceptions:

| Download | Where | Reason |
| --- | --- | --- |
| tmux (apt) | `test-browser` in `ci.yml` | apt tries again itself and checks signatures; the runner image normally has tmux |
| Hermes plugin (pip) | `integrations` in `ci.yml` | pip tries again itself |
| The pinned okf release | `pin` in `okf-vendor-pin.yml` | runs only when the vendored skill changes; tried again, and the next step compares every file with the repository |
| npm 11 | `npm` in `release.yml` | npm tries again itself and checks the integrity hash |
| Claude Code (npm) | `windows` in `windows-smoke.yml` | npm tries again itself and checks the integrity hash |
| Herdr for Windows | `terminal` in `windows-terminal.yml` | runs only when the Windows path changes; tried again and checked by sha256 in the same step |
| curl and xz (apt) | `wsl` in `computer-use-windows.yml` | apt tries again itself and checks signatures |
| Node | `wsl` in `computer-use-windows.yml` | a fresh WSL home has no cache; tried again and checked against `SHASUMS256.txt` |
| The packed `@overdeck/core` (npm) | `wsl` in `computer-use-windows.yml` | that install is what the job tests |
| socat source | `build` in `socat-build.yml` | a tag build; tried again and checked by sha256 |

The test reads `run:` text only. These downloads happen inside a script or a
vendor's action, and are exceptions too:

| Download | Where | Reason |
| --- | --- | --- |
| Node and Claude Code in WSL | `scripts/windows-smoke/probe-wsl.sh` | a fresh WSL home has no cache; Node is tried again and checked against `SHASUMS256.txt` |
| npm packages and Herdr | `scripts/bare-host-smoke.sh` | that install is what the smoke tests |
| Herdr | `npx-replace-smoke.mjs` | the smoke starts the dashboard, which gets it. Its npm packages come from a setup step, `install-deps.mjs package <file.tgz>`, which fills npm's cache; the smoke then installs without the network, three tries at most (PAN-7650) |
| flyctl, buildx, the WSL image | `build-workspace-image.yml`, the WSL jobs | the vendor's action downloads them |
| Alpine image | `socat-build.yml` | pinned by digest |

## When the Windows and desktop workflows run

A Windows or macOS runner is slow to get, and every runner that one of these
holds is one that the required checks wait for.

| Workflow | A pull request that changes its paths | A push to `main` that changes them | By hand |
| --- | --- | --- | --- |
| `windows-conversation.yml` (`installer`, `packed-app`) | yes | yes | yes |
| `windows-terminal.yml` (`terminal`) | yes | no | yes |
| `windows-smoke.yml` | yes | no | yes |
| `desktop-build.yml` | yes | no | yes, and `release.yml` calls it |

The paths stand in each file. [WINDOWS.md](WINDOWS.md#run-the-checks-on-a-branch)
shows how to start the Windows trials by hand.

**The rule.** A path filter belongs on `pull_request`, and on `push` only with
`branches: [main]`. A `pull_request` filter compares the pull request with its
base, so a merge of `main` into the branch changes nothing there. A `push` filter
compares the commits of the push, so the same merge brings every file of `main`
into it. A `push` trigger without `branches` also runs for every tag, because
GitHub ignores path filters for a tag. `tests/unit/ci-workflow.test.ts` holds the
rule for the three Windows workflows.

**Minutes** (PAN-8242), measured on 2026-12-31 from the start and end of every
job. "After" is a replay of the same runs under the new rules, not a measurement.

| Workflow | Range | Before | After |
| --- | --- | --- | --- |
| `windows-conversation` and `windows-terminal` | the first 8 hours of the trial, to 2026-12-31 00:18 UTC | 79 runs, 1,577 min | 325 min, and 7 merges on `main` × 40 min |
| the same | a week, projected from those 8 hours | about 15,600 min | about 3,200 min, and 16 merges on `main` × 40 min = 640 min |
| `windows-smoke` | 7 days to 2026-12-31 00:20 UTC | 36 runs, 1,849 min | at most 15 runs, 677 min |
| `desktop-build` | the same 7 days | 86 runs, 4,181 min | unchanged |

The week of the trial is projected by the pull request runs of `ci.yml`: 101 in
the 8 hours and 997 in the 7 days. Of the 1,577 minutes, 1,064 came from the
`push` trigger on feature branches. The `windows-smoke` replay does not count a
pull request that changes `.bun-version`, which now starts it too.

`desktop-build.yml` has none of these mistakes, so it stays as it is: it took
4,181 minutes in that week. It has no `push` trigger and one run per pull
request, and each of its runs belonged to a branch that changed one of its paths,
or was started by hand. `bun.lock` is in its list on purpose, so the minutes of
that week come from dependency updates.

## Build Tools

### tsdown (CLI, Server, Contracts, Scripts)

All TypeScript bundling uses [tsdown](https://tsdown.dev/) (powered by Rolldown, the Rust-based bundler). Four separate configs:

**CLI** — `tsdown.config.ts` (repo root)
- **Entry points**: `src/cli/index.ts`, `src/index.ts`
- **Format**: ESM
- **Output**: `dist/cli/index.js`, `dist/index.js`, plus type declarations
- **`shims: true`**: Auto-injects `createRequire`, `__filename`, `__dirname` for ESM→CJS interop
- **`deps.alwaysBundle`**: Workspace packages (`@overdeck/*`) are bundled into the output
- **`clean: true`**: Wipes `dist/` before building (dashboard build runs after)
- **`hash: 'content'`**: see [Chunk names follow the content](#chunk-names-follow-the-content)
- **Lazy command loading (PAN-4195, PAN-6443)**: `dist/cli/index.js` statically imports only Commander, chalk, the group loader, the generated help stubs, `src/cli/cli-preflight.ts` and `src/cli/cli-run.ts`. `pan --version` returns before program construction (`maybePrintVersionAndExit` in `cli-preflight.ts`), and in an isolated agent verb forwarding also runs there. Telemetry (`src/cli/telemetry.ts`, PostHog, the config loader) loads only after the command finishes (`cli-run.ts`). A command that rebuilds `dist/` while it runs, such as `pan release stable`, can no longer import a chunk it has not loaded yet; `cli-run.ts` tolerates this for the exit finisher (PAN-6849), and any other import needed after the build must be loaded before it. Command implementations load when their command runs: commands defined in `src/cli/index.ts` use `lazyAction(() => import('./commands/x.js'), 'xCommand')` (`src/cli/lazy-action.ts`), and group modules (`registerXCommands`/`createXCommand`) are listed in `src/cli/command-groups.ts` and registered only when argv invokes one of their names (`src/cli/command-group-loader.ts`; `pan admin` nests its own table). Root `--help`, `-h` and `help` register every group from `src/cli/command-group-help-stubs.generated.ts` without importing any group module; after changing a group's top-level commands, regenerate it with `npx tsx scripts/generate-cli-help-stubs.ts` (the `cli-help-stubs` contract gate and `tests/unit/cli/command-groups.test.ts` catch drift, and the test checks the output is byte-identical to full registration). Unknown names still register every group for real, so help output is unchanged. Don't add a static import of a command module to the entry: `tests/unit/cli/startup-lazy-load.test.ts` traces `pan --version`, `pan --help`, `pan help` and two subcommand helps with `tests/helpers/module-trace.mjs`, fails on command-only packages or a module count over budget, and bans `effect`, `posthog-node` and `yaml` on the three metadata invocations. Lazily loaded modules land in `dist/` chunks, not `dist/cli/`, so resolve package files with `packageRoot` from `src/lib/paths.ts`, never a relative walk from `import.meta.url`.
- **Exit and piped output (PAN-6907)**: a command ends by returning or by calling `exitCli(code)` (`src/cli/exit.ts`); `process.exit()` is refused by ESLint in `src/cli/commands/**/*.ts`. `exitCli` waits for the exit finalizer, then drains queued stdout/stderr (`drainStdio`, `src/cli/stdio.ts`) before it exits, with no timeout — a reader that stays open and never reads holds the process open. A Commander exit (help, a usage error) reaches `runCli` as a thrown `CommanderError` instead of calling `process.exit()` itself, because `throwOnCommanderExit` (`src/cli/commander-exit.ts`) overrides every command's `exitOverride` before `runCli` parses; `runCli` drains, then exits with the error's code without running the telemetry finalizer. A reader that closes early (`pan … | head`) does not stop the command: `ignoreClosedReaders` (also `src/cli/stdio.ts`), installed at the entry before any output, silences the resulting `EPIPE` and the command runs to its own end. `src/cli/stdio.ts` and `src/cli/commander-exit.ts` have no runtime imports, so they load on every metadata invocation. A command asks questions on the terminal through `prompt` (`src/cli/prompt.ts`), never through `inquirer` itself: on Ctrl+C, Ctrl+D or closed input the door ends the command with `exitCli(130)`, so no later step runs.

**Dashboard Server** — `src/dashboard/server/tsdown.config.ts`
- **Entry point**: `main.ts` → `dist/dashboard/server.js`
- **Format**: ESM, platform: node
- **`shims: true`**: Auto-injects `createRequire`, `__filename`, `__dirname`
- **`deps.alwaysBundle`**: `@overdeck/*` workspace packages
- **`deps.neverBundle`**: Native bindings (such as `node-pty`) and Bun-specific modules (`bun:*`)
- **`clean: false`**: Preserves `dist/dashboard/public/` (frontend build output). After a good build, `scripts/old-server-output.mjs` removes the `.js` and `.js.map` files of older builds right in `dist/dashboard/` (PAN-7810). While a dashboard runs from that folder, it removes nothing and says so, because the dashboard loads some of its files later
- **Code-split**: Rolldown produces multiple chunks (entry + shared modules)
- **`hash: 'content'`**: see [Chunk names follow the content](#chunk-names-follow-the-content)

**Contracts** — `packages/contracts/tsdown.config.ts`
- **Entry point**: `src/index.ts`
- **Format**: ESM (`.mjs`) + CJS (`.cjs`) dual output
- **Output**: `packages/contracts/dist/`
- **Type declarations**: `.d.mts`
- Note: TypeScript consumers still import from raw source (`./src/index.ts`) via the `exports` map. Only the CJS `require` path uses compiled output.

**Hook bundles** — `sync-sources/hooks/tsdown.config.ts`
- **Entry points**: `overdeck-hook.ts` and `statusline.ts` → `dist/hooks/*.cjs`, with their code cache; `record-cost-event.ts` and `semgrep-edit-hook.ts` → `dist/hooks/*.js` (no `.d.ts`). Each CommonJS entry has a configuration of its own, because one configuration for two would put the code they share into a third file
- **Standalone**: every dependency is inlined (`deps.alwaysBundle`), and `@overdeck/contracts` is aliased to its source, because the bundles run from `~/.overdeck/bin/` with no `node_modules`
- **Build output, CI-checked**: see [Hook bundles are build output](#hook-bundles-are-build-output)

#### Chunk names follow the content

The CLI and the server configuration set `hash: 'content'`. By default tsdown 0.23 names a chunk after the list of its modules, so a chunk with changed code keeps its name. A process that still runs would then load half of a newer build. `scripts/old-server-output.mjs`, `src/lib/deploy/deployment-coherence.ts` and `src/cli/cli-run.ts` rely on a new name for new content. Entry files have no hash.

### Vite (Dashboard Frontend)

Standard Vite + React build configured in `src/dashboard/frontend/`.

![Dashboard React Architecture](./diagrams/react-architecture.png)
*Dashboard frontend component hierarchy: Entry → App Shell → State (Zustand) → Transport (Effect RPC) → Feature Pages → Shared Components → Hooks*

- **Output**: `dist/dashboard/public/`
- **TypeScript**: Checked via `tsc` before Vite build

## `__dirname` Resolution in Bundled Server

**This is a critical detail that affects runtime file resolution.**

tsdown bundles server code into `dist/dashboard/server.js` (plus code-split chunks). The `shims: true` option auto-injects `__dirname` resolution for ESM:

```javascript
// Injected by tsdown shims
var __dirname = /* dirname of import.meta.url */;
```

This means `__dirname` in the bundled code resolves to **`dist/dashboard/`** — the directory where `server.js` lives. Any code that uses `join(__dirname, 'relative/path')` must have files placed relative to `dist/dashboard/`, not relative to the original source location.

### Specialist Prompt Templates

All specialist and planning prompts are stored as Mustache templates with YAML frontmatter in `src/lib/cloister/prompts/`. At runtime, callers use the unified `renderPrompt()` loader from `src/lib/cloister/prompts.ts`:

```typescript
import { renderPrompt } from './prompts.js';

const prompt = renderPrompt({
  name: 'merge',
  vars: { ISSUE_ID, BRANCH_NAME, WORKSPACE_PATH, /* ... */ },
});
```

The loader reads templates via `resolvePromptsDir()`, which handles both the dev path (`src/lib/cloister/prompts/`) and the bundled path (`dist/dashboard/prompts/`). In production, `__dirname` = `dist/dashboard/`, so templates are loaded from `dist/dashboard/prompts/<name>.md`. The build pipeline copies these files:

```
src/lib/cloister/prompts/*.md → dist/dashboard/prompts/
```

This copy step is part of `build:dashboard:server` in `package.json`.

**Template catalogue** (as of v0.5.0): `work.md`, `planning.md`, `review.md`, `test.md`, `merge.md`, `sync-main.md`, `resume-work.md`, `handoff-to-work.md`, `identity-wake.md`.

**If you add a new prompt template**: Place it in `src/lib/cloister/prompts/`, declare its `requires`/`optional` vars in frontmatter, and call `renderPrompt({ name, vars })`. Missing required vars, unknown vars, and YAML errors all throw `PromptError` at render time (fail loud). See [Prompt Templates reference](../reference/prompts.mdx) for the full authoring guide.

### Development Mode (`npm run dev`)

In dev mode, `tsx` runs TypeScript directly from source. `__dirname` resolves to the actual source directory (e.g., `src/lib/cloister/`), so prompt templates are found without any copy step. This means **template issues only surface in production builds**.

## Output Structure

After `npm run build`:

```
dist/
├── cli/
│   ├── index.js              # CLI entry point (tsdown)
│   └── index.d.ts            # CLI type declaration
├── index.js                   # Library entry point (tsdown)
├── index.d.ts                 # Library type declaration
├── dashboard/
│   ├── server.js              # Effect server entry (tsdown)
│   ├── *.js                   # Server code-split chunks (tsdown/Rolldown)
│   ├── prompts/               # Specialist prompt templates (copied)
│   │   ├── handoff-to-work.md
│   │   ├── identity-wake.md
│   │   ├── merge.md
│   │   ├── planning.md
│   │   ├── resume-work.md
│   │   ├── review.md
│   │   ├── sync-main.md
│   │   ├── test.md
│   │   └── work.md
│   └── public/                # React frontend (Vite)
│       ├── index.html
│       └── assets/
│           ├── index-*.css
│           └── index-*.js
├── *.js                       # CLI code-split chunks (tsdown/Rolldown)
└── *.js.map                   # Source maps
```

- `dashboard/public/assets/` also carries named `vendor-react-*.js`,
  `vendor-query-*.js` and `vendor-motion-*.js` chunks, `boot-vendor-*.js` with the
  other libraries of the entry page, and up to four `command-deck*-*.js` for the
  Command Deck (Rolldown
  `codeSplitting.groups`, PAN-6444, PAN-7369) plus hundreds of on-demand route,
  dialog and library chunks that load only when a tab actually navigates
  or opens them; run `node src/dashboard/frontend/scripts/initialLoadReport.mjs`
  to list what the entry page still fetches eagerly.

## Running the Dashboard

The dashboard server must be run from the **repository root** (not from `dist/`):

```bash
node dist/dashboard/server.js
```

It serves the frontend from `dist/dashboard/public/` and loads prompt templates from `dist/dashboard/prompts/`.

For development, `npm run dev` watches source files and restarts automatically. No build step needed.

## Adding New Assets

If new non-JS files need to be available at runtime (templates, configs, etc.):

1. Place the source file in the appropriate `src/` location
2. Add a copy step to the relevant build script in `package.json`
3. Use `mkdir -p` + `cp` (not `cp -r` which nests on re-run)
4. Verify the file is found both in dev mode (`tsx`) and production (`node dist/...`)

## Electron Desktop App (`apps/desktop`)

The `apps/desktop` workspace builds the native Electron app using tsdown (for main/preload) and electron-builder (for packaging).

### Build Commands

| Command | What it does |
|---------|-------------|
| `npm run build` (from `apps/desktop/`) | Compiles main.ts + preload.ts via tsdown → `dist-electron/` |
| `dist:linux` | Packages as Linux AppImage (x64) |
| `dist:mac` | Packages as macOS DMG + Squirrel.Mac ZIP (arm64) |
| `dist:win` | Packages as Windows NSIS installer (x64) |
| `npm run dev` | Parallel: tsdown watch + Electron launcher |

Run all commands from `apps/desktop/` (or use workspace syntax: `bun run --cwd apps/desktop ...`).

`dist:win` first runs `scripts/check-shell-line-endings.mjs` over the files it packs. It fails when a shell file has CRLF line ends, because bash cannot run such a file. `.gitattributes` keeps `*.sh` and `sync-sources/` on LF in every checkout, also with `core.autocrlf=true`.

Each `dist:*` command also stamps the generated `latest*.yml`/`beta*.yml` manifest with the dashboard and agent protocol versions. It writes `minimumSystemVersion: 22.0.0` into the `*-mac.yml` manifests only, so that the updater in an installed app does not offer the update to a Mac older than macOS 13 (`22.0.0` is the Darwin number that `os.release()` reports there). The release workflow uploads those manifests, native packages, ZIP, and blockmaps together; missing manifests fail the packaging command before a release can be created.

### tsdown Config (`apps/desktop/tsdown.config.ts`)

- **Entry points**: `src/main.ts`, `src/preload.ts`
- **Format**: CJS (required by Electron's main process)
- **Output**: `dist-electron/main.js`, `dist-electron/preload.js`
- **`deps.neverBundle: ["electron"]`** — Electron is provided by the runtime, never bundled
- **`deps.alwaysBundle`**: `@overdeck/*` workspace packages (contracts etc.)

### Start check on the Mac

After `desktop-build.yml` has packed the Mac app, its job `desktop (mac)` starts `Overdeck.app` once, before the upload
(PAN-8390). `apps/desktop/scripts/check-app-starts.mjs` drives it with Playwright's `_electron`. It makes a fresh home
folder, gives the app a short environment with no variable of the runner's secrets, and runs six steps. Each prints
`ok <name>`, and a failed one prints `::error title=Mac app start::<name>: <reason>` and ends the check with code 1:

| Step | Limit | Proves |
| --- | --- | --- |
| `port 7825 is free` | 10 s | no other dashboard can answer in place of the app |
| `the app launches` | 60 s | the process starts, and its user data folder is inside the fresh home |
| `the window appears` | 120 s | Electron reports a window as visible |
| `the window shows the dashboard` | 45 s | that window shows the Home composer from `http://127.0.0.1:`, so not an error page or an empty window |
| `the app quits` | 15 s | after `app.quit()` the process ends with code 0 and no signal |
| `no process of the app is left` | 10 s | no program that runs from the app folder is left |

The artifact `mac-app-start-<attempt>` is kept for 7 days, after green and red runs. It holds `app.log` (what the app
printed, and the reason of a failed step), the dashboard's log files, `window.png` (the page) and `screen.png` (the
screen).

The check does not prove that a downloaded app passes Gatekeeper, and it starts no agent: with `CI` set, the app
installs no tools.

To run it by hand on a Mac, quit Overdeck first (port 7825 must be free), then from the repository root:

```bash
bun run build && bun run build:desktop:mac
node apps/desktop/scripts/check-app-starts.mjs apps/desktop/dist/mac-arm64/Overdeck.app/Contents/MacOS/Overdeck /tmp/mac-app-start
```

A `tmux` server that the app started stays running afterwards, as after any quit of the app. It belongs to the fresh
home, not to your own Overdeck. The script also runs on the unpacked Linux AppImage (`squashfs-root/overdeck`) where
there is a display.

### Windows installer

electron-builder's NSIS template unpacks the app into `$PLUGINSDIR\7z-out` in Temp and then copies every file into the target folder. The app has more than 10,000 files, so that writes all of them twice, and Defender reads both copies. An update runs the old uninstaller first, so the target folder is empty then too, and the copy protects nothing (PAN-8227).

`apps/desktop/build/installer.nsh`, which electron-builder includes by itself, replaces the macro `extractUsing7za` with the one in `build/extract-in-place.nsh`, which unpacks straight into the target folder:

- `Nsis7z::Extract` reports no error. If the target folder then holds less than `ESTIMATED_SIZE`, the installer says that Overdeck could not be unpacked completely and ends with code 2, also with `/S`. A chosen folder that already holds other files can hide a loss. `AddFolderSize` in `installer.nsh` adds up the sizes from the folder listing. `GetSize` of `FileFunc.nsh` opens every file, so Defender reads all of them while the installer waits.
- The replacement is included from `customCheckAppRunning`, the only hook between the definition of `extractUsing7za` and its use. The same macro skips the question whether Overdeck runs when the target folder has no `Overdeck.exe`, as in a fresh install. It takes three PowerShell starts. An update and the uninstaller ask as before.
- If the replacement is not used, `customInstall` stops the build with `!error`, so an update of electron-builder cannot bring the copy back unnoticed.

After an update of electron-builder, compare these with its `templates/nsis`: `extractUsing7za` and its caller in `include/extractAppPackage.nsh` and `include/installer.nsh`, and `CHECK_APP_RUNNING`, `_CHECK_APP_RUNNING` and the `!ifmacrondef customCheckAppRunning` block in `include/allowOnlyOneInstallerInstance.nsh`. The `packed-app` job of `.github/workflows/windows-conversation.yml` installs and then updates the app.

### macOS Signing and Notarization

Packaging uses electron-builder 26, with Electron exact-pinned to `45.8.2` in `apps/desktop/package.json` (an exact version, not a range, because `bun update` does not move exact pins — bumping Electron requires editing the pin by hand). Electron 45 embeds Node 24.24 (module ABI 150) and needs macOS 13 or newer. Pick the newest supported major that is tested here and clears every open advisory for the `electron` npm package, at its newest patch that is at least 7 days old.

Since Electron 42 the `electron` package no longer downloads its binary in `postinstall`. `require("electron")` downloads it on first use instead, synchronously, into `node_modules/electron/dist`. So the first `prepare-server-resources.mjs` load check, the first `start`, or the first launch of an npx/global `@overdeck/desktop` install fetches it. That needs network access and a writable `node_modules/electron`; for a root-owned global install, run `npx install-electron --no` once as the installing user, from inside the installed `electron` package directory (for example `cd "$(npm root -g)/@overdeck/desktop/node_modules/electron"`). The `overdeck-desktop` launcher prints that directory when the download fails. `electron-builder` downloads its own copy for packaging.

`build.mac` sets `notarize: false`, which disables electron-builder's built-in notarization. Notarization instead runs in the `afterSign` hook (`apps/desktop/scripts/notarize.cjs`), and only when all three App Store Connect API-key environment variables are present:

- `APPLE_API_KEY` — path to the API key `.p8` file
- `APPLE_API_KEY_ID` — the key's Key ID
- `APPLE_API_ISSUER` — the API key Issuer ID

These are set by the macOS runner in `.github/workflows/release.yml`. Without them the hook logs a skip and the app still ships, signed but not notarized (downloaders see a Gatekeeper warning).

`@electron/notarize` is pinned to the 3.x line, which is ESM-only; the `.cjs` hook loads it with a plain `require("@electron/notarize")`, which works via Node's `require(esm)` support on Node >= 22.12 (verified under 22.22 — no `await import()` fallback is needed). `notarize()` staples the ticket itself; the hook's extra `xcrun stapler staple` call afterward is redundant but harmless.

### Native Addon Rebuild

The native addons the packaged server loads, `@lydell/node-pty`, `sodium-native` and `@parcel/watcher`, ship Node-API prebuilds, so one binary works under both the system Node and Electron's embedded Node; no ABI-specific rebuild is needed. `scripts/prepare-server-resources.mjs` proves it before packaging: it loads node-pty and the sodium-native channel stack under the real Electron binary (`ELECTRON_RUN_AS_NODE=1`) and fails the build if either does not load, or if the Electron binary itself cannot be fetched.

`scripts/afterPack.cjs` and the `postinstall` script still call `electron-rebuild` on a best-effort basis; a failure there is logged and ignored, and nothing depends on it.

### Extra Resources

electron-builder bundles the following into the packaged app under `resources/`:

| Source | Destination | Purpose |
|--------|-------------|---------|
| `dist/dashboard/server.js` | `resources/server/server.js` | Embedded dashboard server |
| `dist/dashboard/public/` | `resources/server/public/` | Static frontend assets |
| `apps/desktop/resources/` | `resources/resources/` | App icons |

Run `npm run build` (root) before `dist:linux` / `dist:mac` to ensure server.js and public/ are up to date.

### Dev Workflow

```bash
# Terminal 1: build root (server + frontend)
npm run build

# Terminal 2: watch Electron main/preload
cd apps/desktop && npm run dev:bundle

# Terminal 3: launch Electron (restarts when dist-electron/ changes)
cd apps/desktop && npm run dev:electron
```

In dev mode, the `BrowserWindow` loads from `VITE_DEV_SERVER_URL` (Vite HMR). In packaged mode it loads `overdeck://app/index.html` from bundled static assets.

📖 **[Full desktop app reference →](./DESKTOP-APP.md)**

## Troubleshooting

**"Template not found" errors**: The prompt `.md` files are missing from `dist/dashboard/prompts/`. Run `npm run build:dashboard:server` to copy them, or do a full `npm run build`.

**"Module not found" for native modules**: `node-pty` is marked as external in the tsdown config (`deps.neverBundle`) and must be installed as a runtime dependency. Run `npm rebuild node-pty` after Node.js version changes.

**Frontend not updating**: Vite builds to `dist/dashboard/public/`. If changes don't appear, clear browser cache or check that `build:dashboard:frontend` ran.
