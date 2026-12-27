plan-digest: 7a0b7fe2432cd08b5cd89250a01bc0e79b8904b1f13130fe5b52948f4f1a3d9a

## blocks-the-design: the OKF download runs after the marker

WI-4 places the marker after the last setup step, but `.github/workflows/okf-vendor-pin.yml:29-33` has only checkout before `scripts/vendor-okf-skill.sh --check`. That script downloads the pinned tag with a single `curl` at `scripts/vendor-okf-skill.sh:96-107,133`. A GitHub connection failure there happens after the marker, so this pull-request job still turns red and the relay cannot give it a setup verdict. This contradicts FR-4 and FR-5 in `.pan/drafts/PAN-7556.md:46-50`. The script already accepts `--tarball` (`scripts/vendor-okf-skill.sh:8,101-105`): fetch the archive in a retried setup step before the marker, then pass that archive to `--check`.

## blocks-the-design: an earlier recovered network error can trigger a rerun

WI-5.1 matches a network error anywhere in a setup job's log (`.pan/drafts/PAN-7556.md:175-183`). `scripts/ci/install-deps.mjs:30-38,52-76` prints failed attempts and can later succeed, so its earlier `403` remains in the job log. In `test-browser`, this install precedes the Chromium setup and `Install tmux` (`.github/workflows/ci.yml:667-684`). If the install recovers but `Install tmux` then fails for a non-network reason, the planned marker runs with no `SETUP_FAULT`; the old `403` gives a false setup verdict. The relay would rerun the job and hold feedback for the actual failure. Match the network error only within the failed setup step's log section, using the job step list already fetched by WI-5.1, and test a recovered network error followed by a different failure.

## sharpens-framing: cache-first has an unstated WSL exception

FR-1 says a tool downloaded by a `run:` step comes from a cache first (`.pan/drafts/PAN-7556.md:41-42`), but WI-1.3 only adds retries and checksum to the Node downloads in `.github/workflows/computer-use-windows.yml:191-196` and `scripts/windows-smoke/probe-wsl.sh:107-112`. Both run on a fresh WSL home with no Actions cache step in their jobs. Add an explicit cache for the Node archive, or name these downloads as exceptions to FR-1 and state why.
