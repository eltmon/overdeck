# Managed socat and bubblewrap (agent isolation prerequisites)

PAN-6073. Claude Code's Linux sandbox, which agent isolation (PAN-5754) uses, needs two binaries:
`socat` for its network bridge and `bwrap` (package `bubblewrap`) for the sandbox itself. Overdeck
installs both; the user never runs an install command for them. macOS needs neither: Claude Code
uses Seatbelt there.

## socat: a pinned build in `~/.overdeck/bin`

- **Source.** `.github/workflows/socat-build.yml` runs on a `socat-v<version>` tag. It checks the
  upstream tarball against a pinned sha256 (cross-checked with Arch's and Alpine's packages), builds
  a static musl binary in a digest-pinned Alpine image for x86_64 and aarch64, and refuses a
  dynamic binary or one that fails a UNIX-to-TCP bridge smoke test. It publishes a prerelease
  (never Latest) with the binaries, the upstream source tarball (socat is GPLv2), `SHA256SUMS` and
  build-provenance attestations. `gh attestation verify socat-linux-<arch> -R eltmon/overdeck`
  names the workflow and commit that built an asset.
- **Install.** `src/lib/isolation-prereqs/socat.ts` (`ensureSocatInstalled`), run by `pan install`
  and `pan sync` on Linux. It downloads `socat-linux-<arch>` from that release and hashes it in
  memory. Only bytes that match `SOCAT_SHA256` are written to a non-executable temporary file in
  `~/.overdeck/bin`, then made executable and renamed to `socat`. A mismatch writes nothing. A copy
  that already matches is left alone, and one that does not is replaced by a verified download.
- **No record.** The pinned sha256 is the record; `verifyManagedSocat` derives the state from the
  file each time. socat is not listed in `~/.overdeck/bin/.overdeck-manifest.json`: that manifest
  belongs to hook sync, which prunes entries without a source in `sync-sources/hooks/`.
- **Why `~/.overdeck/bin`.** Isolated agents cannot write it, so a sandboxed agent cannot replace
  the binary that runs outside its sandbox. Never place it under `~/.overdeck/tmp`, which they can
  write.
- **Seam for the isolated launcher.** `resolveManagedSocat()` returns the managed path only when it
  matches the pin, else null. `socatPathEntry()` is the directory (`~/.overdeck/bin`) to put on the
  isolated launch's PATH. Claude Code finds socat through PATH; its `socatPath` setting is honored
  only from admin-managed settings.
- **`pan doctor`** shows the version (`socat -V`) and whether the sha256 matches the pin
  (`src/cli/commands/doctor-socat.ts`).

### Updating socat

1. In `socat-build.yml`, set `SOCAT_VERSION`, `SOCAT_URL` and `SOCAT_SHA256`. Check the new
   tarball's hash against at least one distribution package (Arch `PKGBUILD`, Alpine `APKBUILD`).
   Land the change through review.
2. Push the tag `socat-v<version>` at the merge commit on `main`, over SSH.
3. When the release exists, take each asset's sha256 from its `SHA256SUMS`, check it with
   `gh attestation verify`, and set `SOCAT_VERSION` and `SOCAT_SHA256` in
   `src/lib/isolation-prereqs/socat.ts`. The next `pan sync` replaces every older copy.

## bubblewrap: the distribution package

On Ubuntu, bubblewrap's right to create user namespaces comes from the AppArmor profile that the
distribution package installs as root, so a copy in user space would not work.
`src/lib/isolation-prereqs/bubblewrap.ts` (`ensureBubblewrap`):

- `pan install` in a terminal runs the install command for the detected package manager (apt-get,
  dnf, pacman, zypper or apk; detection is `detectLinuxPackageManager` in
  `src/lib/prereqs/registry.ts`) attached to the terminal, so sudo asks for the password once. A
  declined or failed sudo reports the command; the install continues.
- Every other run never prompts and prints the one command left: `pan sync`, `pan install` without
  a terminal, and any run inside an Overdeck agent or conversation pane (`OVERDECK_AGENT_ID` or
  `OVERDECK_CONVERSATION` set), because nobody types a password there.
