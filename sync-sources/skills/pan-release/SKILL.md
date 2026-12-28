---
name: pan-release
description: Overdeck-specific stable vs canary release workflow from main
allowed-tools:
  - Bash
  - Read
---

# Overdeck Release Workflow

Use this skill when the user asks how to release Overdeck, whether they should use a `develop` branch, or how stable vs canary publishing works.

## Core policy

Overdeck develops directly on `main`.

`main` is the active development branch, not the stable channel by itself. A release only happens when someone intentionally cuts and pushes a tag.

Do not recommend GitFlow or a long-lived `develop` branch unless the user explicitly asks for a different workflow.

## Release channels

### Stable
- Version format: `X.Y.Z`
- Tag format: `vX.Y.Z`
- npm dist-tag: `latest`
- GitHub Release: normal release

### Canary
- Version format: `X.Y.Z-canary.N`
- Tag format: `vX.Y.Z-canary.N`
- npm dist-tag: `canary`
- GitHub Release: prerelease

## Preferred operator flow

Every stable release checks the pending changelog entries and ends with a
clean-install check. Neither step is optional, though the public changelog
itself is left unchanged when there are no pending entries or the target
version's block already exists (a retag).

1. **Check the pending entries.** Run `ls changelog.d` and fix any wording you
   want to change, in a normal commit, before releasing. `pan release stable`
   folds every entry file into a dated `<Update>` block at the top of
   `changelog.mdx` and deletes the entry files in the release commit, unless
   there are no entries or a block for the target version already exists, in
   which case it leaves `changelog.mdx` unchanged and still releases; it
   refuses to proceed on a malformed entry, a misnamed file, or a leftover
   Upcoming block, and `pan release canary` never folds. Details:
   `docs/RELEASING.md`, "Update the public changelog". Both `pan release
   stable` and `pan release canary` also stamp the `@overdeck/core` pins
   under `integrations/`.
2. Run:
   ```bash
   pan release check
   ```
   Without a green `desktop-build` run of these files it starts one on `main` and
   is red. Wait about 30 minutes for the run, then check again. `pan release
   stable` and `pan release canary` make no tag without it.
3. Create a stable or canary release:
   ```bash
   pan release stable --version 0.7.1
   pan release canary --version 0.8.0-canary.1
   ```
4. Push intentionally:
   ```bash
   git push origin main
   git push origin v0.7.1
   ```
5. **Verify a clean install after npm shows the new version.** Run the advertised
   launch command with an empty cache and an empty global prefix, so a global
   install on this machine can't hide a broken package:
   ```bash
   node scripts/verify-clean-install.mjs X.Y.Z
   ```
   It must print `✓ a clean install of @overdeck/core@X.Y.Z starts`. The script
   removes its 2.2 GB folder when it ends; never repeat the check by hand with
   `mktemp -d`, which leaves that folder on the disk. If npm fails (for example `reading 'edgesOut'` or
   `EUNSUPPORTEDPROTOCOL`), the release is broken for every new user: fix it and
   ship a patch release the same day.

   If the `npm` job instead failed with `::error::<pkg>@<version> is not
   visible on npm`, npm most likely still holds the version in **automated
   review** (PAN-6425): its Versions tab on npmjs.com shows **Validating**,
   and the hold ends on its own, in about 30 to 55 minutes so far (about 56
   minutes for `@overdeck/core@0.96.4`). Wait until
   `npm view <pkg>@<version> version` prints the version, then re-run the
   failed `npm` job (`gh run rerun <run-id> --failed`). Only if the Versions
   tab shows no hold, check for a **staged** version (PAN-5595) with
   `npx --yes npm@11 stage list <pkg>` and
   `npx --yes npm@11 stage view <stage-id>`, and approve only the stage id
   whose output shows that exact package and version, with
   `npx --yes npm@11 stage approve <stage-id>` (2FA, npm 11.15 or later). If
   the job failed with `is listed on npm, but its tarball did not download`,
   wait until the tarball URL answers, then re-run. Never publish the same
   version again. If the release notes list a package under "Not published
   to npm" (npm refused it with `ENEEDAUTH`/`E401`/`E404`), save its
   Trusted Publisher, then re-run the `npm` job with
   `gh run rerun <run-id> --job <npm job databaseId>` — not `--failed`,
   since the `npm` job succeeded. If it is listed as not on npm yet, do the
   one-time bootstrap instead. For "npm publish not confirmed", check the
   package's Versions tab first. See `docs/RELEASING.md`, "A secondary
   package was not published", for the full recovery. See
   `docs/RELEASING.md` for details.

## What the CLI does

`pan release stable` and `pan release canary`:
- validate the version format
- require release-from-`main`
- require a clean working tree
- run preflight verification
- update `package.json`
- create a release commit
- create an annotated tag
- print push commands instead of pushing automatically

## Publishing (how a pushed tag actually ships)

Pushing a `vX.Y.Z` tag triggers `.github/workflows/release.yml`, which **publishes
`@overdeck/core`, `@overdeck/contracts`, `@overdeck/desktop`, `@overdeck/okf`
and `@overdeck/timelapse` to npm (okf and timelapse are each skipped with a
warning until their one-time bootstrap) and cuts the GitHub Release with
desktop binaries — automatically**. There is **no manual
`npm publish`, no token, and no OTP**. A failed okf or timelapse publish
(`--secondary`) only warns and never fails the job (PAN-6997): with no
Trusted Publisher (`ENEEDAUTH`), the GitHub Release lists the package under
"Not published to npm"; with any other npm error, it lists the package
under "npm publish not confirmed" instead:

- CI authenticates via **npm Trusted Publishing (OIDC)** — the workflow's
  `id-token: write` plus a Trusted Publisher configured on each package. The
  publish steps are retry-safe (skip a package if that version already
  exists) and publish every package first; one final step then waits
  up to 75 minutes for npm to list every version and serve its tarball, so
  the reviews (about 30 to 55 minutes each) overlap instead of adding up,
  failing with recovery instructions otherwise (PAN-5595, PAN-6425, PAN-6593).
- **Do NOT add `registry-url` or a `NODE_AUTH_TOKEN` to the npm job's
  `setup-node`.** `registry-url` writes a dummy `_authToken` into `.npmrc` that
  shadows OIDC and makes `npm publish` fail with a 404. (This broke the
  v0.30.0/v0.30.1 publishes; removing it was the fix.)

Prerequisites that must stay true or publishing breaks:
- Each `@overdeck/*` package has a **Trusted Publisher** on npmjs.com
  (GitHub Actions · `eltmon`/`overdeck` · `release.yml`). Without one,
  `@overdeck/core`, `@overdeck/contracts` or `@overdeck/desktop` fails the
  whole release; `@overdeck/okf` or `@overdeck/timelapse` is just left out
  of it (PAN-6997).
- **No `workspace:*` in runtime `dependencies`** — bundled workspace packages
  (e.g. `@overdeck/contracts`) belong in `devDependencies`, or consumers'
  `npm install` fails with `EUNSUPPORTEDPROTOCOL`.
- **No test frameworks in runtime `dependencies`** (`vitest`, `@effect/vitest`,
  `@vitest/*`, `jest`, `@playwright/test`). 0.60.0–0.62.0 shipped `@effect/vitest`
  there, and its peer graph crashed `npx @overdeck/core` with `reading 'edgesOut'`.
  `scripts/lint-dist-externals.mjs` fails the build on this.
- `publishConfig.access: "public"` on every publishable package.

First-time setup for a brand-new package (npm org creation, the one-time
bootstrap publish, configuring the Trusted Publisher) and full publish
troubleshooting live in `docs/RELEASING.md`.

## Releasing as an agent (guards you will hit)

An agent cutting a release trips guards a human operator never sees. All three
have sanctioned levers — **never reach for `--no-verify`**, which is a one-way
door.

**1. The commit path guard.** `scripts/guard-flywheel-orchestrator-commit.sh`
(via `.husky/pre-commit`) refuses a `flywheel-orchestrator` commit that touches
anything outside `docs/FLYWHEEL-STATE.md` and the state paths — and a release
commit necessarily touches three `package.json` files. The guard's own
operator-directed escape hatch is:

```bash
OVERDECK_OPERATOR_COMMIT=1 pan release stable --version X.Y.Z
```

It mirrors `OVERDECK_OPERATOR_PUSH=1` for the push guard. Use it only when the
operator has actually directed the release.

**2. The push guard.** `scripts/guard-agent-main-push.sh` exempts `conv-`
prefixed agent ids except `conv-flywheel`, and never pipeline roles, so pushing `main` and the tag needs:

```bash
OVERDECK_OPERATOR_PUSH=1 git push origin main
OVERDECK_OPERATOR_PUSH=1 git push origin vX.Y.Z
```

**3. Preflight tests failing for the wrong reason (PAN-3081 / PAN-3189).** The
per-agent `~/.overdeck/agents/<id>/git-guard` shim used to intercept
`git reset --hard` and `git rebase` *inside test fixtures that legitimately run
them against their own temp repos*, so preflight reported failures that did not
exist — **10 failures with the shim on `PATH`, 0 without.**

PAN-3189 fixed both halves at the source: the guard now fires only for git
commands targeting the agent's own worktree, and each launcher strips any
inherited guard directory from `PATH` before installing its own. A session
spawned since that landed needs no workaround.

A session started *before* it — or any shell that inherited an old shim — can
still see the artifact. Check first, and only reach for the workaround if the
shim is actually there:

```bash
echo $PATH | tr ':' '\n' | grep git-guard    # expect: your own agent's dir, or nothing
CLEAN=$(echo $PATH | tr ':' '\n' | grep -v git-guard | paste -sd:)
PATH="$CLEAN" npm test          # must be genuinely green
pan release stable --version X.Y.Z --skip-tests
```

`--skip-tests` is legitimate **only** when you have run the suite clean and seen
it pass. It skips a corrupted measurement, not the verification itself.

**Ordering note.** If `git push origin main` is rejected because the remote moved
ahead, merge rather than rebase (`git rebase` is blocked by the agent git guard)
and push again. Push the tag even if `main` is momentarily behind — the tag is
its own ref and triggers the publish workflow independently.

## Notes

- Stable is for “ship this to normal users now.”
- Canary is for “publish a real prerelease without moving latest yet.”
- The GitHub workflow decides whether to publish `latest` or `canary` based on the tag format.
- If asked for docs, point to `docs/RELEASING.md`.
