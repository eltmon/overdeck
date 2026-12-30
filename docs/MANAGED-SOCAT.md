# Managed socat and bubblewrap (agent isolation prerequisites)

PAN-6073. Claude Code's Linux sandbox, which agent isolation (PAN-5754) uses, needs two binaries:
`socat` for its network bridge and `bwrap` (package `bubblewrap`) for the sandbox itself. Overdeck
installs socat itself, without sudo. bubblewrap must come from the distribution package: an
interactive `pan install` installs it through sudo when agent isolation is in use, and every other
run prints the one command to run. macOS needs neither: Claude Code uses Seatbelt there.

Both `pan install` and `pan sync` run this step last (`src/lib/isolation-prereqs/step.ts`), so a
slow download or a sudo prompt never holds up anything else they do.

## socat: a pinned build in `~/.overdeck/bin/isolation`

- **Source.** `.github/workflows/socat-build.yml` runs on a `socat-v<version>` tag. It checks the
  upstream tarball against a pinned sha256 (cross-checked with Arch's and Alpine's packages), builds
  a static musl binary in a digest-pinned Alpine image for x86_64 and aarch64, and refuses a
  dynamic binary or one that fails a UNIX-to-TCP bridge smoke test. It publishes a prerelease
  (never Latest) with the binaries, the upstream source tarball (socat is GPLv2), `SHA256SUMS` and
  build-provenance attestations. `gh attestation verify socat-linux-<arch> -R eltmon/overdeck`
  names the workflow and commit that built an asset.
- **Install.** `src/lib/isolation-prereqs/socat.ts` (`ensureSocatInstalled`) downloads
  `socat-linux-<arch>` from that release and hashes it in memory. Only bytes that match
  `SOCAT_SHA256` are written, to a new, exclusively created (`wx`), non-executable temporary file in
  `~/.overdeck/bin/isolation`, which is then made executable and renamed to `socat`. A mismatch
  writes nothing. A regular file that already matches is left alone. Anything else at the path (a
  file that does not match, a symlink) is never trusted and is replaced by a verified download.
- **Retries.** `pan sync --if-changed` (the startup sync) skips when its inputs are unchanged, but
  socat is not one of those inputs, so before skipping it installs socat when the managed copy does
  not verify. A failed download is retried on the next startup sync.
- **No record.** The pinned sha256 is the record; `verifyManagedSocat` derives the state from the
  file each time. socat is not listed in `~/.overdeck/bin/.overdeck-manifest.json`: that manifest
  belongs to hook sync, which prunes entries without a source in `sync-sources/hooks/`.
- **Why `~/.overdeck/bin/isolation`.** Isolated agents cannot write `~/.overdeck/bin`, so a
  sandboxed agent cannot replace the binary that runs outside its sandbox. Never place it under
  `~/.overdeck/tmp`, which they can write. The directory holds only `socat`.
- **Seam for the isolated launcher.** Call `resolveManagedSocat()` first. It returns the managed
  path only when that is a regular file matching the pin, else null. Only then PREPEND
  `socatPathEntry()` (`~/.overdeck/bin/isolation`) to the isolated launch's PATH. Prepend, never
  append: isolated agents can write directories that are often on PATH, such as the pnpm and yarn
  bin directories, and an agent-written `socat` there must never win. The directory holds only
  socat, so prepending it shadows nothing else. Claude Code finds socat through PATH; its
  `socatPath` setting is honored only from admin-managed settings.
- **`pan doctor`** shows the resolved path, the version (`socat -V`) and whether the sha256
  matches the pin (`src/cli/commands/doctor-socat.ts`).

### Updating socat

1. In `.github/workflows/socat-build.yml` (on `main` since #6076), set `SOCAT_VERSION`,
   `SOCAT_URL` and `SOCAT_SHA256`. Check the new tarball's hash against at least one distribution
   package (Arch `PKGBUILD`, Alpine `APKBUILD`). Land the change through review.
2. Push the tag `socat-v<version>` at the merge commit on `main`, over SSH.
3. When the release exists, take each asset's sha256 from its `SHA256SUMS`, check it with
   `gh attestation verify`, and set `SOCAT_VERSION` and `SOCAT_SHA256` in
   `src/lib/isolation-prereqs/socat.ts`. The next `pan sync` replaces every older copy.

## bubblewrap: the distribution package

On Ubuntu, bubblewrap's right to create user namespaces comes from the AppArmor profile that the
distribution package installs as root, so a copy in user space would not work.
`src/lib/isolation-prereqs/bubblewrap.ts` (`ensureBubblewrap`):

- **Sudo only when it will be used.** `pan install` asks for sudo only when agent isolation will be
  used (`agentIsolationWillBeUsed` in `step.ts`): the build contains it (`AGENT_ISOLATION_IN_BUILD`,
  true since #5993) and the raw `~/.overdeck/config.yaml` does not set
  `agents.isolation.enabled: false`. Otherwise it prints the command as information.
- **Interactive `pan install`.** With a person at the terminal, it runs the install command for the
  detected package manager (apt-get, dnf, pacman, zypper or apk; detection is
  `detectLinuxPackageManager` in `src/lib/prereqs/registry.ts`) attached to the terminal, so sudo
  asks for the password once. `pan` ignores Ctrl-C while sudo runs, and this is the last step of the
  install, so a declined, failed or interrupted sudo leaves the rest of the install done and prints
  the command.
- **Everything else never prompts** and prints the one command left: `pan sync`, `pan install`
  without a terminal, and any run inside an Overdeck agent or conversation pane
  (`OVERDECK_AGENT_ID` or `OVERDECK_CONVERSATION` set), because nobody types a password there.

## The dashboard

`GET /api/prerequisites` carries an `isolation` section on Linux
(`src/lib/isolation-prereqs/report.ts`, `checkIsolationPrerequisites`): whether agent isolation
will be used, whether `bwrap` is on PATH, whether the managed socat verifies, and the exact command
for each missing tool. When isolation is on, either missing tool keeps the full **Get set up**
card on Home. **Set up** on the socat row installs and verifies the managed binary. If that
fails, the row says why and offers **Try again**. **Set up** on the bubblewrap row opens a terminal
window with the package manager's command (`src/dashboard/server/services/setup-terminals.ts`), and sudo
asks for the password there. The dashboard itself never sees that password.

When isolation is off (on `main` until #5993 sets `AGENT_ISOLATION_IN_BUILD`), neither row is shown, and
`pan doctor` shows no "socat not installed" row either; a socat copy that does not verify is always
reported there.
