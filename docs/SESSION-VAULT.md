# Session Vault

Session Vault gives agent conversations versioned, encrypted, off-machine storage and
lets another machine continue them. It ships as the `pan vault` command group
([PAN-2609](https://github.com/eltmon/overdeck/issues/2609)); the PRD is
`.pan/drafts/pan-2609.md`. Everything here also works standalone: `npm install -g
@overdeck/core` with no `pan install`, no dashboard, no Herdr and no registered
projects (NFR-7). `pan vault` sends no telemetry (P-12).

## Model

| Term | Meaning |
| --- | --- |
| **Vault** | One user's encrypted store of conversations, keyed by one 32-byte vault key. Lives in a git remote the user owns (`pan vault setup <git-url>`); a `dir:<path>` backend exists for tests and NAS mounts. |
| **Backend** | An immutable object store plus compare-and-swap refs (`src/lib/vault/store/types.ts`). Layout on `git` and `dir`: `VAULT-FORMAT` marker, `objects/<id[0:2]>/<id>`, `refs/<name>`. Ref names are keyed HMACs, so the backend cannot link records to conversations. One object name is reserved rather than content-addressed: `objects/keywrap/v1`, the scrypt-wrapped vault key for the optional passphrase, written and deleted only through `putSlot`, which publishes immediately (PAN-4328). `putObjects` rejects it. `casRefs(ops)` is an all-or-nothing CAS over several distinct refs (an op without a value only asserts a version), and `casRef` is its single-op form; `discardUnpublished()` drops objects no ref write has published (PAN-4333). The third backend is `overdeck://vault` on overdeck.ai (see [The vault on overdeck.ai](#the-vault-on-overdeckai)). All three pass the shared contract suite (`tests/unit/lib/vault/store/contract.ts`). |
| **Record** | One saved conversation: an encrypted ref value (`r/<hmac>`) holding owner, harness, title, cwd, the LOG, the VIEW pointer, segments, settlements and lineage (`SessionRecord` in `src/lib/vault/format.ts`). |
| **Chunk** | The lines one settlement added, stored as `{ v, codec: "zstd", lineHashes, lines }`, compressed and sealed with AES-256-GCM. The chunk id is `HMAC-SHA256(K_id, plaintext)[:40]` and is the associated data, so a chunk cannot be swapped under another id. |
| **LOG** | The ordered chunk ids of a record: every native line ever saved, byte for byte. |
| **VIEW** | Where a resumed session starts: the LOG position of the last compaction boundary (Claude Code `isCompactSummary`, Codex `{"type":"compacted"}`), running to the end. |
| **Settlement** | One save of a transcript: continuity check, secret scan, chunk upload, record update, CAS. Version *n* is the state after settlement *n*. Each entry may carry a `wip` field: an encrypted snapshot of the owner's uncommitted code, or why one was skipped (see [Carrying your code](#carrying-your-code)). |
| **Owner** | The machine whose native file the record follows. Only the owner appends; another machine takes over by **adoption**. |
| **Adoption** | `pan vault resume` on another machine: a CAS that adds a segment for the new machine, then materializes the VIEW into a fresh native session file. Two machines racing get exactly one owner; the loser sees `Already continued on <label>`. |
| **Segment** | One owner period in a record: `{ environmentId, nativeSessionId, logStart, prefix, tail }`. The prefix describes the lines an adopter materialized; the tail is the last 16 line hashes of the native file as settled. |
| **Machine identity** | `${OVERDECK_HOME}/environment-id.json`, shared with PAN-3762: `{ v, environmentId, label, createdAt }`, created once, never re-minted. |

## Encryption and the key

- The vault key `K` is 32 random bytes at `${OVERDECK_HOME}/vault/key` (mode 0600).
- The recovery phrase is the BIP-39 encoding of `K` (24 words = 256 bits + 8-bit checksum),
  not a seed derivation. `pan vault join` proves the phrase by decrypting the header ref.
- Sub-keys via HKDF-SHA256: `K_enc` (AES-256-GCM), `K_id` (chunk ids), `K_ref` (ref names).
- Every object and ref value is encrypted before it reaches the backend; a private GitHub repo
  holding plaintext transcripts would be one leaked token away from every secret an agent
  ever printed (D-3).

**Key loss.** Anyone with the 24 words can read the vault. Losing every device and the
recovery phrase loses the vault: there is no server-side recovery, by design.

### Key rotation and the key ring

A lost or revoked machine still holds `K`. `pan vault rotate-key`
([PAN-4333](https://github.com/eltmon/overdeck/issues/4333)) replaces `K` with a new key
`K'` so that machine can read nothing written afterwards. It can still read everything
written before: it already holds that key.

**What is re-encrypted.** Ref names are HMACs under `K_ref`, so a new key means new names.
Rotation re-seals every record ref, every machine ref and the header under `K'`. Chunks,
settlement-archive chunks and WIP parts are not re-encrypted; they keep their ids and the
key they were sealed under.

**Header fields.** The header value gains two optional fields
(`VaultHeader` in `src/lib/vault/format.ts`):

| Field | Value |
| --- | --- |
| `rotatedAt` | ISO time of the last rotation. Absent before the first one. |
| `keyRing` | The retired keys, base64 of 32 raw bytes each, newest first. Sealed under the current key like the rest of the header. |

A machine that holds the current key reads the ring from the header; a machine that holds
only a retired key cannot. `parseKeyRing` rejects any entry that is not the canonical
base64 of exactly 32 bytes.

**Ring fallback.** `openKeyring` (`src/lib/vault/keyring.ts`) loads the ring into
`VaultSubkeys.previous`. Only `decodeChunk` and `decodeWipParts` fall back through it: they
try the current sub-keys, then each retired key, and check the content id with the `K_id` of
the key that decrypted. Ref reads (`decryptRef`, `readVaultHeader`) and every encode function
use the current key only.

**Retired-ref marker.** Each old `r/` and `m/` name is overwritten with
`{ v: 1, type: "retired", at }` sealed under the retired key (`RetiredRefMarker`), not
deleted. Sync and status skip refs the current key cannot open and count them: `retired`
when a ring key opens the value, `unreadable` when no key does. A junk ref therefore never
stops a sync.

**One batch.** New-name refs, markers and the new header are written in one
`VaultStore.casRefs` call. On git that is one commit (`vault: batch`) and one push, so no
reader sees a half-rotated vault. A conflict (another machine settled in between) re-reads
every ref and retries, up to 5 times, with no delay. The dir backend cannot publish a batch
atomically; it writes the ops in the order given. The batch is therefore ordered new-name
refs, then markers, then the header. If the process dies part-way, the header is still
sealed under `K`, and running `pan vault rotate-key` again retries the batch with the same
`K'` and moves what is left.

**Crash-safe order.** `src/lib/vault/rotate.ts` does, in this order:

1. write `K'` to `${OVERDECK_HOME}/vault/key.next` (0600, atomic) before any backend write;
2. `discardUnpublished()`, then the one `casRefs` batch: the point of no return;
3. replace or remove `keywrap/v1` with `putSlot`;
4. write `K'` to `vault/key`;
5. the CLI prints the new recovery phrase;
6. the CLI removes `key.next`.

While `key.next` exists every other verb refuses (the Stop hook stays silent and exits 0).
Running `rotate-key` again resumes: if the header already opens with the key in `key.next`
the batch was committed and only steps 3 to 6 run; otherwise the batch is retried with the
same key. Every refusal of the verb (declined prompt, weak passphrase, missing flag, a key
that does not open the vault, an unreachable backend) happens before `key.next` exists.
If another machine rotates first, a `key.next` left here can no longer finish: `rotate-key`
refuses with the re-join hint, and `pan vault join` removes `key.next` when it saves the
new key.

**Write guard.** `openVault` hands every verb a `KeyGuardedStore` bound to the header
version its key opened. Every ref write carries an assert of that version in the same
`casRefs` batch. A rotation changes the header, so a machine with a retired key gets
`conflict`, the guard re-reads the header, finds it no longer opens, and throws
`VaultKeyRetiredError`. `refresh` and `putSlot` check the header the same way, so a stale
machine cannot re-wrap a retired key under a passphrase. Nothing is published under a
retired key on the git backend.

**Re-join.** `pan vault join <backend>` on a machine already configured for that backend
refreshes its clone, verifies the new key against the header, calls
`discardUnpublished()`, and replaces `vault/key`. The local index and list cache are kept:
vault ids survive a rotation, so the next save continues each owned record under its new
ref name.

**Residual window (dir backend only).** The dir backend publishes objects when
`putObjects` writes them. A stale machine that passes its header check in the milliseconds
before a rotation commits can leave one unreferenced object sealed under the retired key.
No record points at it. This cannot happen on git: such objects stay untracked in the stale
clone and `discardUnpublished()` removes them at re-join, so they are never pushed.

**Git credentials.** Rotation does not revoke write access to the remote. Revoke or rotate
the lost machine's git credentials as well.

**Upgrade first.** A client older than PAN-4333 that holds `K'` reads refs but cannot decode
chunks sealed before the rotation. Upgrade every machine before rotating.

## Passphrase unlock

A second machine can join by typing a vault passphrase instead of the 24 words
([PAN-4328](https://github.com/eltmon/overdeck/issues/4328)). The vault key `K` is wrapped
under the passphrase and stored on the backend as the reserved slot `objects/keywrap/v1`.
The passphrase is never stored anywhere, and setting or removing a passphrase does not
change `K`; only `pan vault rotate-key` does. The recovery phrase is still the root of
recovery: removing the passphrase never locks you out.

`keywrap/v1` is UTF-8 JSON with exactly these eight fields (`src/lib/vault/keywrap.ts`):

| Field | Value |
| --- | --- |
| `v` | `1` |
| `kdf` | `"scrypt"` |
| `N`, `r`, `p` | scrypt cost; written as `131072`, `8`, `1` |
| `salt` | base64 of 16 random bytes |
| `nonce` | base64 of 12 random bytes |
| `ct` | base64 of AES-256-GCM(`K`) plus its 16-byte tag (48 bytes), associated data `overdeck-vault-keywrap-v1` |

- The key-encryption key is `scrypt(normalize(passphrase), salt, 32, { N, r, p, maxmem: 256 MiB })`.
  Node's default `maxmem` (32 MiB) rejects `N = 131072, r = 8`, so `maxmem` is mandatory.
  The derivation is async `crypto.scrypt`, never `scryptSync`.
- `normalize` is NFKC, trimmed, with every whitespace run collapsed to one space. Wrap,
  unwrap and the strength check all use the normalized form.
- The blob is validated before any derivation: `N` a power of two in [2^14, 2^20],
  `1 <= r <= 16`, `1 <= p <= 4`, `128·N·r·p <= 256 MiB`, exact field sizes, no extra keys.
  A malicious backend therefore cannot make a client allocate unbounded memory. A malformed
  blob makes `join` print a warning and fall back to the recovery phrase.
- A wrong passphrase fails GCM authentication locally, so `join` reads nothing else from the
  backend and writes nothing.

**Strength.** A typed passphrase must be at least 16 characters (code points, after
normalization), must not be on a short blocklist of well-known phrases, and must use at least
6 distinct characters. The default is a generated passphrase of 6 words drawn uniformly from
the EFF long wordlist (`src/lib/vault/eff-wordlist.ts`), about 77.5 bits.

**Offline guessing.** Anyone who holds the backend bytes can guess the passphrase offline.
Each guess costs 128 MiB and one scrypt derivation, so a generated passphrase is out of
reach, but a weak typed one is not. Use a generated passphrase unless you have a reason not to.

**Backend operation.** `VaultStore.putSlot(name, bytes | null)` overwrites or deletes a
reserved slot and publishes before it resolves; last write wins. The dir backend writes
atomically or unlinks. The git backend refreshes the clone, stages only `objects/keywrap`
(pending content objects never ride along), commits `vault: keywrap` and pushes; a
non-fast-forward push is retried up to three times, and any other push failure resets the
clone and throws `VaultOfflineError`.

## Commands

```bash
pan vault setup <git-url> [--hooks] [--passphrase-file p | --generate-passphrase | --no-passphrase]
                                            # enable; prints the recovery phrase ONCE, offers passphrase unlock
pan vault join <git-url> [--phrase-file p | --passphrase-file p]
                                            # second machine: passphrase first when one is set
pan vault passphrase set [--passphrase-file p | --generate]   # turn passphrase unlock on (or change it)
pan vault passphrase remove                 # turn it off; joining needs the recovery phrase
pan vault rotate-key [--yes] [--passphrase-file p | --generate-passphrase | --no-passphrase]
                                            # after losing a device: new key, new recovery phrase printed ONCE
pan vault status [--json]
pan vault save <id|path> | --all [--since <date>] [--harness <h>]
pan vault save --hook                       # Claude Code Stop hook: stdin JSON, silent, exit 0
pan vault sync
pan vault list [--json]                     # local cache only
pan vault show <id> [--json]                # turns, assistant text, versions
pan vault resume <id>[@<version>] [--cwd <dir>] [--no-launch] [--on-drift continue|note|cancel] [--no-code] [--worktree <dir>]
pan vault exclude [path] [--origin <url>] [--session <id>]
pan vault include [path] [--origin <url>] [--session <id>]
pan vault allow-secret <id|path> <line>
pan vault allow-secret <id> --file <path>    # blocked lines of one file in the code snapshot
pan vault evict [--review] [--confirm <fingerprint>] [--decline <vaultId>] [--reoffer <vaultId>] [--clear]
pan vault restore <id> [--to <path>]
```

`pan vault setup` and `pan vault join` are thin wrappers over `setupVault()`
(`src/lib/vault/setup-core.ts`) and `joinVault()` (`src/lib/vault/join-core.ts`)
([PAN-4446](https://github.com/eltmon/overdeck/issues/4446)). The cores do every state change,
print nothing and return a tagged result; the wrappers own the flags, the TTY prompts (passed
in as callbacks, so every line keeps its order) and every output line and exit code.

With no backend configured, every verb except `setup` and `join` prints
`Session Vault is off. Run: pan vault setup <git-url>` and exits 0.

### Save and sync

`save` settles the named transcript (session id, id prefix or path) or, with `--all`, every
transcript the harness discovery roots find (`~/.claude/projects`, `~/.codex/sessions`, …),
optionally filtered by `--since` and `--harness`. Each settlement prints one verdict:

| Verdict | Meaning |
| --- | --- |
| `appended N lines` | New lines were saved; the version number follows. A code-snapshot outcome may follow (see [Carrying your code](#carrying-your-code)). |
| `noop` | Nothing new since the last settlement. |
| `blocked at line N: <pattern>` | The secret scan hit; nothing was written. Allow the line or exclude the session. |
| `diverged` | A saved line changed or the file shrank; nothing was written. |
| `excluded` | The session matches an exclusion. |
| `offline` | The backend is unreachable; the local index did not advance. |

`sync` settles every owned transcript that grew or has no record in the vault, registers this machine, pulls every record
ref and refreshes the list cache. `pan vault setup --hooks` registers one Claude Code `Stop`
hook that runs `pan vault save --hook` after every turn.

**A refused save.** The vault on overdeck.ai can refuse a write although it was reached, for example because
it is full. The store then throws `VaultRefusedError` with a code (`src/lib/vault/store/types.ts`) and the text
for the user (`store/refusals.ts`); a lost connection stays `VaultOfflineError`. `sync` stops settling, still pulls
every record, prints the text after its counts and exits 1. `save --all` stops at the first refusal. The Stop hook
stays silent and exits 0. The local index does not advance, so the next sync saves what was refused. Only
`object-too-large` concerns one transcript: it is an error of that transcript, and the others go on. When only the
code snapshot is refused, the conversation is saved and the settlement records the snapshot as `skipped: 'error'`
with the reason. `SyncReport.refused` carries the code and text to the dashboard, which does not show them yet
([#8161](https://github.com/eltmon/overdeck/issues/8161)).

### Resume, versions and drift

`resume <id>` compares the target directory's git state (origin, HEAD, branch, dirty
counts) with the state saved at the last settlement. On a difference it asks on a TTY:
continue, continue with a note injected as the first message, or cancel. `--on-drift`
answers non-interactively; a non-TTY run without it cancels and writes nothing.
`resume <id>@<n>` first forks a new record whose history is the parent's through version
*n* (the parent is never written), then materializes that.

Claude Code and Codex resume natively: the VIEW is written as a new session file with only
the `sessionId` (and, when the cwd changed, `cwd`) values rewritten, and `claude --resume
<id>` or `codex resume <id>` is launched in the target directory (`--no-launch` prints the
command). Codex indexes the rollout from its sessions directory itself; the vault never
writes a Codex SQLite file (checkpoint outcome 2026-09-28: `opened`). Other harnesses get a
markdown seed digest at `<cwd>/.overdeck-vault-seed-<vaultId>.md`.

**Dashboard: Continue here.** A browse copy of a conversation another machine owns has a
**Continue here** button ([PAN-4437](https://github.com/eltmon/overdeck/issues/4437)). Its
dialog reads `GET /api/vault/sessions/:vaultId/continue-preview`, which writes nothing, and
continues with `POST /api/vault/sessions/:vaultId/continue`. The target checkout is chosen in
this order: the saved `cwd` when it exists here; else the registered project whose
`github_repo` or `gitlab_repo` matches the record's git origin (case-insensitive, first
match wins); else, when the origin parses, the dialog offers **Clone and register <slug>**,
which opens the Add-project dialog in clone mode with the URL filled in; else it names
`pan vault resume <id8> --cwd <dir>`. The browser never chooses a directory. A captured code
snapshot is applied in place on a clean checkout. On a dirty checkout it goes into a new
`scratch/vault-<id8>` workspace, unless the checkout already holds that exact snapshot; a
dirty checkout that is not a registered project is refused, because no workspace can be
created for it. A placed snapshot means no drift check; otherwise the drift choices are
Continue, Continue with a note (the same first message as `--on-drift note`) and Cancel. The
continue step re-reads the record: if another machine took it over after the dialog opened,
or lost a concurrent adoption race, the dialog shows `Already continued on <label>.` and no
native file or conversation row is written. The continued conversation is a managed
conversation; Codex records adopt into that conversation's private Codex home
(`${OVERDECK_HOME}/agents/<tmuxSession>/`), not `~/.codex`. `@<version>` forks and harnesses
other than Claude Code and Codex stay CLI-only.

### Carrying your code

Resume moves the conversation, and since
[PAN-4329](https://github.com/eltmon/overdeck/issues/4329) it also moves the uncommitted
code the conversation was working on, so it works even when the origin machine is off.

**What is captured.** Every tracked and untracked file in the working tree, and every local
commit that no remote-tracking ref contains, as one git bundle
(`src/lib/vault/wip-capture.ts`). Capture builds a WIP commit from a temporary index seeded
with a copy of yours, so it never touches your index, worktree, stash or branches; it creates
and deletes one temporary `refs/overdeck/wip/<vaultId>-<pid>` ref. A checkout with nothing
uncommitted and nothing unpushed records `clean` and uploads nothing.

Edits to files marked assume-unchanged or skip-worktree are captured too
([PAN-7383](https://github.com/eltmon/overdeck/issues/7383)): capture clears the marks in the
temporary index only. A marked file that is not on disk depends on the mark. Assume-unchanged
records it as deleted. Skip-worktree keeps it as the index has it, because that is how a sparse
checkout leaves a file out. New and edited files outside the folders of a sparse checkout are
captured, and the files that are not checked out stay in the tree. The marks do not travel with
the snapshot, so a marked file that differs shows as changed after a resume.

**What is excluded.** Files matched by `.gitignore` (unless already tracked), the
staged-versus-unstaged split (everything arrives unstaged), submodule internals, a submodule
pointer moved but not staged and any other nested git repository (PAN-6845: `git add` would
run the filter commands its config names), and LFS or filter content beyond its git-clean form. Sessions outside a git checkout carry no snapshot.

**When.** Only the machine that owns the record captures. The Stop hook and `pan vault save`
capture every time (`force`); `pan vault sync` captures at most once per 5 minutes and skips
when neither HEAD nor the working tree changed. When the transcript did not grow, a forced
capture replaces the latest settlement's snapshot in place, so version numbers do not move.
The 5 most recent snapshots are kept per record; older entries are dropped from the record.

**Size cap.** A bundle larger than `wipMaxBytes` (default 50 MB) is not uploaded; the
settlement records `skipped: too-large` with its size and `save` prints
`code snapshot skipped: <size> exceeds the <cap> cap`.

**Secrets.** Before upload, the added lines of every commit the bundle carries are scanned
with the same patterns as transcripts. A hit uploads nothing, records `skipped: secret`, and
`save` prints the file and pattern (never the value) with the command to allow it:
`pan vault allow-secret <id> --file <path>`, then `pan vault save` again. The transcript
itself still saves. A credential in a marked file blocks the snapshot in the same way, as one
in an untracked file does. Marked files are often local settings, so check them first.

**Storage.** The bundle is split into 8 MiB parts, each zstd-compressed and sealed with
AES-256-GCM under the vault key, and stored as ordinary vault objects. Snapshots are
**never pushed to your git host**: the project's origin never sees them, and the vault
backend sees only ciphertext.

**Apply.** `pan vault resume` applies the latest captured snapshot before adopting: it
fetches origin, verifies and unbundles the snapshot, checks out the branch at the saved HEAD
(creating or fast-forwarding it; a branch with commits the snapshot lacks, or one checked out
in another worktree, is left alone and HEAD is detached at the saved commit), then applies
the changes unstaged. The files are written with the line-ending settings of the target
checkout (see [Windows](#windows)). The target checkout must be clean. A dirty checkout is
never written to: at a TTY resume offers a fresh worktree at `<cwd>-vault-<id>`; otherwise it exits 1 and
names `--worktree <dir>`, which applies into a new worktree instead. An applied snapshot
replaces the drift prompt. A skipped snapshot prints `No code snapshot: skipped (<reason>)`
and the drift prompt runs as before. `--no-code` skips the code step entirely. Resuming on
the machine that owns the record skips it too, since the code is already there.

### Exclusions and secrets

A conversation is excluded when its cwd is under an `exclude.paths` entry (whole path
segments, so `/a/b` does not cover `/a/bc`), its git origin is in `exclude.origins`, or its
session id or vaultId is in `exclude.sessions`. Excluding a saved session replaces its record
with a tombstone `{ v, type: "session", vaultId, tombstone: true }`; chunk objects stay in the
backend's history as ciphertext.

The secret scan uses the blocking subset of `src/lib/secret-redaction.ts`: API keys, GitHub
and Slack tokens, AWS access keys, JWTs, database URLs, basic-auth URLs and PEM private keys.
`FOO=bar` and `token: x` shapes stay redaction-only because they appear in ordinary shell
output. `pan vault allow-secret <id|path> <line>` stores the line's hash in
`${OVERDECK_HOME}/vault/allowed-secrets.json` so that line never blocks again.

### Eviction (opt-in, confirmation required)

Nothing deletes a transcript automatically (NFR-10, decision D-7). With `vault.evict`
set to `true` in `${OVERDECK_HOME}/vault/config.json`, each sync adds eligible transcripts to
a pending-deletion batch (`${OVERDECK_HOME}/vault/eviction-batch.json`). Eligible means: every
settleable line is in the vault, the covering chunk reads back from the backend and its line
hashes match the file, and the file has been quiet for `liveQuietMinutes` (default 30).

1. `pan vault evict --review` (the default) prints each path, harness, title, size and
   verification status, the total, and a **fingerprint**. It deletes nothing.
2. `pan vault evict --confirm <fingerprint>` re-runs the checks on every entry immediately
   before deleting it through `src/lib/cloister/transcript-deletion-door.ts`. If the batch
   changed since the review, it deletes nothing and prints the new fingerprint. Entries whose
   file grew or moved are kept with a reason.
3. `--decline <vaultId>` keeps a transcript out of future batches until `--reoffer`;
   `--clear` empties the batch without deleting or declining anything.
4. `pan vault restore <id>` rebuilds an evicted transcript byte for byte at its original
   path (or `--to <path>`); it refuses to overwrite an existing file.
5. In the dashboard, Settings → Session Vault shows the same batch; "Yes, delete these"
   confirms only the entries shown as verified.

## Dashboard (Overdeck mode)

Running under Overdeck ([PAN-4307](https://github.com/eltmon/overdeck/issues/4307)), the
primary dashboard settles conversations automatically and syncs on a timer, and Settings →
Session Vault gives eviction review a UI. This layer is additive: every command above still
works the same way against the same on-disk vault.

- **Auto-settle.** A poller checks every active managed conversation (`claude-code`, `codex`)
  plus every pipeline-agent subject (PAN-4647: any role with a `state.json`, running/starting
  or stopped less than 30 minutes ago) every **15 seconds**. Agent subjects come from a 60-second
  cached scan of agent state (`vault-agent-subjects.ts`), named `agent:<agentId>:<path>` so a
  new session's path makes the old subject drop out and force-settle once. Growth (re-)arms a
  `debounceSec` timer (`vault/config.json`, default **30 seconds**) that settles the transcript
  once it has been quiet that long, so a busy conversation is not settled mid-turn; a first
  settle that mints a record for a pipeline agent names it with `recordTitle`
  (`<issue> <role> agent (<agent id>)`) instead of the transcript's first human text. A Pull
  here transfer also passes `recordTitle`: the owner's conversation title. Session
  end and dashboard shutdown force an immediate settle regardless of the debounce, bounded by a
  **10-second** flush budget on shutdown; anything not settled in time is picked up by the next
  boot's sync cycle.
- **Sync cycle.** The primary dashboard also runs the vault's own sync loop: first cycle
  **5 seconds** after the dashboard starts, then every `syncIntervalSec`, with the engine's
  normal offline backoff when the backend is unreachable. A peer/isolated dashboard
  (`OVERDECK_DISABLE_DEACON=1`, NFR-4) never starts this background service unless
  `OVERDECK_VAULT_IN_PEER=1` is set (below) — it still reads
  the real on-disk vault state through the routes below, it just never advances it.
- **Eviction liveness (D-3).** When `vault.evict` is on, eligibility checks in Overdeck mode
  also ask whether the transcript's conversation (or, for an agent-owned transcript, the agent
  itself) is still alive, via the conversation/agent liveness doors — never
  `src/lib/agents/liveness.ts` alone. A live conversation or agent is never eligible, and a
  liveness check that throws counts as live. No dashboard timer deletes anything on its own;
  eviction still requires the explicit confirm, from the CLI or the panel.
- **Routes.** `GET /api/vault/status`, `GET /api/vault/eviction-batch`,
  `POST /api/vault/eviction-batch/confirm`, `POST /api/vault/eviction-batch/decline`,
  `POST /api/vault/eviction-batch/clear`, `POST /api/vault/eviction-batch/reoffer`,
  `GET /api/vault/sessions/:vaultId/continue-preview` and
  `POST /api/vault/sessions/:vaultId/continue` (Continue here, see "Resume, versions and drift").
  `confirm` re-runs the same eligibility checks as `pan vault evict --confirm` but skips
  re-checking entries already marked `failed` (`skipFailed`), so one failing entry never
  blocks confirming the rest.
- **Setup, join and Sync now** ([PAN-4446](https://github.com/eltmon/overdeck/issues/4446)).
  `POST /api/vault/setup` (body `{ url, passphrase: { mode: 'generate' | 'custom' | 'none' } }`),
  `POST /api/vault/join` (body `{ url, secret: { kind: 'passphrase' | 'phrase', value } }`) and
  `POST /api/vault/sync` run `setupVault()`, `joinVault()` and one sync through the vault-service
  queue, so they never race a sync cycle, a settle or an eviction confirm. Only the operator's
  browser session or a paired device may call them: the internal token and scoped access tokens
  get 403. A core refusal returns 422 `{ code, message }`; `sync` returns 409
  `{ code: 'sync-not-running' }` on a dashboard whose vault service is not running (a peer
  without `OVERDECK_VAULT_IN_PEER=1`), so a peer still never advances the vault. Every response
  is `Cache-Control: no-store`: setup returns the recovery phrase and any generated passphrase
  exactly once, and they are never logged, put in an activity entry, or cached by the panel.
  Settings → Session Vault uses them for **Set up a new vault**, **Join an existing vault**,
  **Unlock this machine** (states `key-missing` and `key-mismatch`) and **Sync now**.
- **Browse copies** ([PAN-4436](https://github.com/eltmon/overdeck/issues/4436)). After each
  sync cycle, every record another machine owns (Claude Code and Codex only) is decrypted to
  `${OVERDECK_HOME}/vault/browse/` (files 0600, directory 0700) and shown in the conversation
  list as `vault-<vaultId>`, marked `from <machine>`. The panel is read-only: in place of the
  composer it shows `pan vault resume <vaultId>`, and `POST /api/conversations/:name/resume`
  returns 409 (`code: 'vault-browse-copy'`). Browse copies never count toward cost totals or the
  conversation ledger, and never appear in the Agents Directory, lanes, the lifecycle poller or
  the pull-request sweep. A record that is tombstoned, now owned by this machine, or gone from
  the vault loses its row and its file at the next sync. The browse cache is a derived copy,
  not a transcript, so it is removed directly and never goes through the deletion door. While
  the vault is off, browse rows stay as the last successful sync left them. The panel's
  **Continue here** button continues the conversation on this machine (see "Resume, versions
  and drift").
- `OVERDECK_VAULT_IN_PEER=1` starts the vault service and the browse copies in a peer
  dashboard. It exists for isolated UAT fixtures that own a throwaway `OVERDECK_HOME`; never
  set it on a peer that shares the primary's home.
- **Continued-on states** ([PAN-4447](https://github.com/eltmon/overdeck/issues/4447)). A local
  conversation whose native file round-tripped through another machine gets a row chip and a
  composer notice reading "Continued on <machine>." with a "View its copy" link to
  `vault-<vaultId>` (the parent's vault id for a fork). A P-6 settlement fork also gets a second
  composer line, "Local turns since then were saved as a fork (<id8>)." The composer stays
  enabled throughout — this machine still owns the native file (or its fork); only the
  read-only browse-copy panel above is ever disabled. The state comes from `round-trip.ts`, a
  pure projection over the local index that reads each list-cache row's `parentVaultId` and
  `forkKind`; a version fork (`forkKind: 'version'`, from `forkRecordAtVersion`) shows no
  continued-on state.
- **Hand off now** ([PAN-4455](https://github.com/eltmon/overdeck/issues/4455)).
  `POST /api/vault/sessions/by-conversation/:name/settle` settles one managed conversation
  immediately, with WIP mode `force`, instead of waiting for the poller's debounce and the
  other machine's sync. The route calls `handOffConversation(name)`
  (`services/vault-handoff.ts`), which calls `settleOnQueue(path, harness, 'force',
  { readBack: true })` (`services/vault-service.ts`). `settleOnQueue` is the one dashboard
  settle path: the poller's settles go through it too, so a hand-off never races a sync cycle,
  and the settled record is read back inside the same queue slot. The response is
  `{ result, … }`: `saved` (200, with `version`, `savedAt`, `title`, `machineLabel`,
  `logLines`, `alreadySaved` for a `noop` settle, `forkedFrom` for a P-6 fork, and `wipProblem`
  when the transcript saved but its code snapshot was skipped), `blocked` (422, with each hit
  and a `pan vault allow-secret <path> <line>` fix), `offline` (422), `not-saved` (422,
  `diverged`, `excluded` or `empty`), `unsupported-harness` (422), `vault-unavailable` (409) or
  `not-found` (404). The same credential rule as setup, join and sync applies. It does not need
  the sync loop, so it works on any dashboard. After a clean save of a live conversation, the
  browser records the hand-off in `localStorage` (`overdeck:handoff-notices`) and the composer
  shows "Handed off at <time>. New messages here will be saved as a separate copy." until the
  operator dismisses it or the session stops; PAN-4447's continuity notice supersedes it. On
  the receiving machine, a browse row's menu offers **Check for new conversations**, which runs
  `POST /api/vault/sync`.

## The vault on overdeck.ai

`overdeck://vault` keeps the vault in the overdeck.ai account that this computer is signed in to
([PAN-4297](https://github.com/eltmon/overdeck/issues/4297)). There is one vault per account, so this is the only
address; any other `overdeck://…` is refused. The service is described in [VAULT-SERVICE.md](VAULT-SERVICE.md). It is
not open yet ([#8162](https://github.com/eltmon/overdeck/issues/8162)).

- **Where the sign-in goes.** Requests carry the device token of `account.json`. They go to `https://vault.overdeck.ai`,
  or to `OVERDECK_VAULT_URL` for tests, never to a host from the backend string or a redirect. When this computer is
  signed in at another account service and `OVERDECK_VAULT_URL` is unset, nothing is sent.
- **The mirror.** `syncOnce` reads every ref one by one, so the store keeps a local copy of all refs, still encrypted, and
  pulls only what changed since the last sequence number. An idle sync of any size sends two requests. `readRef` and
  `listRefs` never use the network. Opening the store pulls only when there is no usable `state.json`: one that names no
  folder, or a folder without a header although refs have arrived, is not usable. A mirror that is pulled from zero grows
  in a new folder, and the rename of `state.json` switches to it, so another process sees all old refs or all new ones.
- **Writes.** A batch goes in parts of at most 500 refs and 4 MiB; the last one commits all of them. After
  the commit the store enters its own values into the mirror, and pulls when somebody else wrote in between. After a
  conflict it pulls before it answers, so the caller reads the winning value. If the mirror then still shows what the
  service refused, the mirror is wrong and is pulled from zero.
- **Lost answers.** A commit is never sent twice. When its answer is lost, the store throws `VaultOfflineError`, although
  the commit may have landed. `settle()` finds out: when the record holds a newer position of this computer than the local
  index, it continues from there, so each line is saved once. The first save of a conversation writes its id to the index
  before it commits, and a fork gets the same id at each attempt, so that a repeated save finds the record of the lost one.
  When the commit was confirmed and only the pull after it fails, the save succeeded, and what it wrote can be read at once.
- **Another vault.** Signing in with another account, or a vault that was emptied, replaces the mirror. `refresh()` then
  throws `vault-gone` once if the old mirror had a header.
- **An emptied vault.** While the vault holds nothing, `openVaultContext()` answers `key-mismatch` with `empty: true`, and
  asks the service each time whether another computer has set it up again. `pan vault setup overdeck://vault` creates it
  with the key of this computer; the recovery phrase stays the same and is not shown again. `sync` then saves every
  conversation of this computer from its first line, because its record is missing. The other computers need no setup.
- **Setup and join.** `openOrInitBackend()` (`src/lib/vault/backend.ts`) opens the backend for both. When they fail, a new
  git clone is removed, but the mirror stays, because another process can use it by then and it holds only encrypted
  copies. A computer beyond the plan's number of saving computers can still join and read; `join` prints the
  reason. When the answer to the first write is lost, setup keeps the new key, because the vault may exist with it.
- **Status.** `pan vault status` asks the service for `Storage:` and `Saving machines:`, and after the end of a plan for the
  day on which a vault above the free cap is deleted; `--json` has the whole answer in `hosted`, or null.
- **Sign-in.** `pan account login` asks for at most 5 seconds whether the account has a vault and, when the vault is off on
  this computer, prints the `pan vault join` command. A failure prints nothing.

## Configuration

`${OVERDECK_HOME}/vault/config.json` (mode 0600):

| Key | Default | Meaning |
| --- | --- | --- |
| `backend` | absent | Git remote URL, `dir:<path>` or `overdeck://vault`. Absent means the vault is off. |
| `exclude` | `{ paths: [], origins: [], sessions: [] }` | Exclusions. |
| `syncIntervalSec` | 300 | Sync loop interval (Overdeck mode). |
| `debounceSec` | 30 | Settle this long after the last transcript growth (Overdeck mode). |
| `evict` | `false` | Maintain the pending-deletion batch. |
| `liveQuietMinutes` | 30 | A transcript modified more recently is live and never eligible. |
| `maxChunkBytes` | 67108864 | Split larger appends into several chunks. |
| `wipMaxBytes` | 52428800 | Largest code-snapshot bundle uploaded; larger ones record `skipped: too-large`. |

`~/.overdeck/config.yaml` is not involved: the standalone CLI must not load the settings schema.

## Files

| Path | Contents |
| --- | --- |
| `${OVERDECK_HOME}/vault/key` | Vault key, 32 raw bytes, 0600. |
| `${OVERDECK_HOME}/vault/key.next` | The new key of a rotation in progress, 0600. Removed when `pan vault rotate-key` finishes. |
| `${OVERDECK_HOME}/vault/config.json` | Configuration above. |
| `${OVERDECK_HOME}/vault/git/` | Local clone of the git backend (branch `main`). |
| `${OVERDECK_HOME}/vault/index.json` | Machine-local index: owned native paths with their tails, and the list cache. Never uploaded. |
| `${OVERDECK_HOME}/vault/allowed-secrets.json` | Allowed line hashes per record. |
| `${OVERDECK_HOME}/vault/eviction-batch.json` | Pending-deletion batch and declines. |
| `${OVERDECK_HOME}/vault/browse/<vaultId>.jsonl`, `${OVERDECK_HOME}/vault/browse/rollout-<vaultId>.jsonl` | Decrypted browse copies of records another machine owns (Claude Code, Codex), 0600. Rebuilt from the vault; safe to lose. |
| `${OVERDECK_HOME}/vault/browse/manifest.json` | Per browse copy: LOG chunks and bytes cached, plus the record metadata, so a refresh appends only new chunks. 0600. |
| `${OVERDECK_HOME}/vault/hosted/refs-<uuid>/`, `hosted/state.json` | Only with `overdeck://vault`: the encrypted refs, and whose they are, how new and in which folder (`{ githubId, vaultId, seq, refs }`). A derived copy; without `state.json` everything is pulled again. Other `refs*` folders are what a replacement left, and the next one deletes them. |
| `${OVERDECK_HOME}/environment-id.json` | Machine identity shared with PAN-3762. |
| `${OVERDECK_HOME}/vault/git.lock`, `index.json.lock`, `allowed-secrets.json.lock`, `eviction-batch.json.lock` | Cross-process lock files (O_EXCL, reclaimed after 30 s if a holder crashed). `hosted/lock` is the same for the mirror, reclaimed after 150 s. Every `pan vault` process shares the clone, the index, the allow-list and the batch, so each read-modify-write runs under its lock. |

## Troubleshooting

- **`offline`** — the backend could not be reached. The git clone was reset to `origin/main`
  and no local commit outlived the failed push; pending objects are rewritten on the next
  attempt. Run `pan vault sync` later.
- **`diverged`** — a saved line changed or the file shrank. The vault never overwrites saved
  history. Compare `pan vault show <id>` with the native file; excluding the session and
  saving again starts a new record.
- **`error: …` in `save --all` or `sync`** — one transcript's settlement threw (for example an
  unreadable file). The other transcripts still settle; fix or exclude the named file.
- **`Your vault on overdeck.ai is full …`, `… computers already save to this vault …`, `This vault has used up its
  requests …`, `This vault holds too many conversations …`** — overdeck.ai refused the save. Nothing in the vault was
  deleted and reading still works. Do what the text says; the next `pan vault sync` saves the rest.
- **`The vault on overdeck.ai is empty now. …`** — the vault was deleted after a plan ended, or this computer is signed in
  with another account. Run `pan vault setup overdeck://vault`, or sign in with the right account.
- **A transcript never becomes eligible for eviction** — eviction requires that restore would
  reproduce the file byte for byte and that the LOG holds exactly this machine's lines. A file
  with blank lines or no final newline, or a record whose LOG was appended twice, is kept on disk.
- **`blocked at line N: <pattern>`** — a secret was found in a new line. Rotate the secret if
  it is real, then `pan vault allow-secret <id|path> N`, or exclude the session.
- **`Already continued on <label>`** — another machine adopted the record first. Run
  `pan vault sync` and resume again to take it over from there.
- **`code snapshot blocked: <file> (<pattern>)`** — the uncommitted code holds a secret.
  Rotate it if it is real, then run the printed `pan vault allow-secret <id> --file <file>`
  and `pan vault save`.
- **`Refusing to apply the code snapshot: … has uncommitted changes`** — resume never
  writes into a dirty checkout. Commit or move your changes, or pass `--worktree <dir>`.
- **`This code snapshot needs commits your clone does not have`** — the snapshot builds on
  commits that `git fetch origin` could not bring in. Fetch or push them, then resume again.
- **`The passphrase did not unlock this vault.`** — the passphrase does not decrypt
  `keywrap/v1`. Nothing was written. Try again, or press Enter at the prompt to use the
  recovery phrase.
- **`The recovery phrase does not match this vault. If the vault key was rotated, use the new recovery phrase or passphrase.`**
  — the words decode but do not decrypt the header. Nothing was written. Check the phrase,
  or use the phrase printed by the last `pan vault rotate-key`.
- **`The passphrase unlocked a key this vault no longer uses. …`** — the keywrap on the
  backend still wraps a retired key, because a rotation has not finished. Use the new
  recovery phrase, or run `pan vault rotate-key` again on the machine that started it.
- **`This machine's vault key was retired by a key rotation. Run: pan vault join <backend> with the new recovery phrase or passphrase.`**
  — another machine rotated the key. Nothing was written. Run `pan vault join <backend>`
  with the new phrase or passphrase; the local index is kept.
- **`This machine's vault key does not open <backend>. If the key was rotated on another machine, run: pan vault join <backend>`**
  — the local clone already shows a header this key cannot open. Re-join as above.
- **`A vault key rotation started on this machine has not finished. Run: pan vault rotate-key`**
  — `vault/key.next` exists. Run `pan vault rotate-key` again; it resumes with the same new
  key and prints the recovery phrase.
- **`Another machine kept writing to the vault. …`** — the rotation batch conflicted five
  times. Stop `pan vault` on the other machines and run `pan vault rotate-key` again.

## Module map

```
src/lib/environment-identity.ts   machine identity (shared with PAN-3762)
src/lib/vault/config.ts           vault/config.json, isVaultEnabled
src/lib/vault/identity.ts         key, recovery phrase, HKDF sub-keys
src/lib/vault/keywrap.ts          passphrase unlock: keywrap/v1 wrap/unwrap, strength, generation
src/lib/vault/eff-wordlist.ts     vendored EFF long wordlist for generated passphrases
src/lib/vault/format.ts           chunk and record wire format, ref names, key ring fallback
src/lib/vault/keyring.ts          openKeyring, KeyGuardedStore: header-verified keys, guarded writes
src/lib/vault/rotate.ts           rotateVaultKey: one-batch key rotation, key.next
src/lib/vault/continuity.ts       line hashes, noop/append/diverged
src/lib/vault/turns.ts            human-turn filter (FR-18); Codex injected prefixes: <environment_context>, <recommended_plugins>, # AGENTS.md instructions, <turn_aborted>, <subagent_notification>
src/lib/vault/secrets.ts          pre-settlement secret scan and allow list
src/lib/vault/cwd-state.ts        bounded git summary and drift comparison
src/lib/vault/backend.ts          opens or creates the backend for setup and join
src/lib/vault/store/{types,dir,git}.ts   VaultStore contract and backends
src/lib/vault/store/hosted.ts     overdeck://vault: the store on overdeck.ai
src/lib/vault/store/hosted-mirror.ts   its local copy of all refs
src/lib/vault/store/hosted-client.ts   its HTTP client: address, token, time limits, refusals
src/lib/vault/store/hosted-wire.ts     routes, error codes and limits, shared with services/vault
src/lib/vault/store/refusals.ts   the text of each refusal of the vault on overdeck.ai
src/lib/vault/local-index.ts      owned tails and list cache
src/lib/vault/exclude.ts          exclusions
src/lib/vault/settle.ts           one settlement
src/lib/vault/sync.ts             sync cycle and backoff loop
src/lib/vault/materialize.ts      VIEW -> native file (Claude Code, Codex), restore
src/lib/vault/adopt.ts            adoption by CAS, version forks
src/lib/vault/seed.ts             seeded digest for harnesses without native resume
src/lib/vault/evict.ts            pending-deletion batch and confirmation
src/lib/vault/wip-capture.ts      WIP code snapshot: temp-index commit, bundle, scan, upload
src/lib/vault/wip-apply.ts        apply a snapshot: verify, unbundle, checkout base, apply
src/lib/vault/open.ts             openVaultContext: resolve backend + open, shared by CLI and dashboard
src/lib/vault/setup-core.ts       setupVault: the cores shared by the CLI verbs and the dashboard; print nothing
src/lib/vault/join-core.ts        joinVault: the cores shared by the CLI verbs and the dashboard; print nothing
src/lib/vault/browse.ts           browse cache: decrypted LOG copies of records other machines own
src/lib/vault/continue-inspect.ts write-free Continue-here preview facts, driftNote
src/lib/vault/round-trip.ts       roundTripStates: continued-elsewhere / forked-locally per owned path
src/cli/commands/vault/*.ts       the pan vault verbs

src/dashboard/server/services/vault-service.ts          boot delay, sync loop, eviction-batch API, snapshot, queued setup/join/Sync now
src/dashboard/server/services/vault-settle-poller.ts    15s liveness poll, debounceSec settle, shutdown flush
src/dashboard/server/services/vault-agent-subjects.ts    pipeline-agent poll subjects: tracking window, transcript path, record title
src/dashboard/server/services/vault-liveness.ts         Overdeck-mode isLive: conversation/agent liveness doors
src/dashboard/server/services/vault-browse-service.ts   after each sync: refresh browse cache, reconcile vault-<id> rows
src/lib/overdeck/conversation-vault-rows.ts             browse-row door: upsert/remove vault-<id> conversation rows
src/dashboard/server/services/vault-continue.ts         Continue here: previewContinue, continueHere
src/lib/overdeck/conversation-vault-continue.ts         Continue here: managed conversation row and resume launch
src/lib/projects/origin-match.ts                        git origin -> registered project (Continue here target)
src/dashboard/server/routes/vault.ts                    the eleven /api/vault/* routes
src/dashboard/frontend/.../sections/SessionVaultSection.tsx   Settings -> Session Vault panel
src/dashboard/frontend/.../sections/SessionVaultSetupForm.tsx Set up a new vault + shown-once recovery dialog
src/dashboard/frontend/.../sections/SessionVaultJoinForm.tsx  Join an existing vault / Unlock this machine
```

`tests/unit/lib/vault/import-graph.test.ts` fails the build if anything reachable from
these modules imports the dashboard, the terminal backends, `src/lib/overdeck/*`, Effect or
node-pty (P-14). `tests/unit/lib/vault/two-machine.e2e.test.ts` runs the whole flow across
two temp homes and scans every object in the bare repository for plaintext.

## Windows

PAN-4331 checked the continue flow (`vault join` → `list` → `resume`, with the code snapshot)
on 2026-09-29 in the `windows-smoke` workflow,
[run 36615182191](https://github.com/eltmon/overdeck/actions/runs/36615182191). The environment
was GitHub's `windows-2022` runner (Windows Server 2022 Datacenter 10.0.20348) with Git for
Windows 2.55.0 and Node 22.23, plus Ubuntu 24.04 in WSL2 on the same runner (Node 22.23,
Git 2.43). Windows 11, and continuing a conversation after dual-booting the machine that saved
it, were not verified.

- **WSL2: supported.** Join, list, resume, the materialized transcript that Claude Code picks
  up, the Claude Code launch and the code snapshot all pass with the checkout in the Linux
  filesystem (`~/w/proj`). Line endings, the exec bit and a symlink arrive as saved. A
  checkout under `/mnt/c` was not tested. The runners have no Claude credentials, so "picks
  up" means `claude --resume <id> -p ping` answers "Not logged in" for the materialized id and
  "No conversation found" for a random one; no reply was exchanged.
- **Native Windows: supported**, checked on 2026-12-31 in
  [run 52869103703](https://github.com/eltmon/overdeck/actions/runs/52869103703) (Git for
  Windows 2.56.1, Node 22.24), in PowerShell and in Git Bash. Join, list, resume, the
  transcript that Claude Code picks up, the code snapshot and the launch of Claude Code by
  `resume` pass with `core.autocrlf=true`, the Git for Windows default. As in WSL2, there were
  no Claude credentials, so no reply was exchanged.
- **The vault clone never changes line endings.** `src/lib/vault/store/git.ts` runs every Git
  command with `-c core.autocrlf=false`, because the store compares bytes: a `VAULT-FORMAT`
  with CRLF is no marker, and `pan vault join` then refused every vault
  ([#4418](https://github.com/eltmon/overdeck/issues/4418)).
- **Line endings, exec bit, symlinks of your project on native Windows:** the snapshot is
  applied with your own Git settings. This is decided
  ([#8251](https://github.com/eltmon/overdeck/issues/8251)), not written byte for byte:
  `git -c core.autocrlf=false apply` fails with "patch does not apply" on a checkout with CRLF;
  blobs copied into the checkout get CRLF again the next time Git touches them; and the snapshot
  holds the Git form of the files, so a save from Windows cannot keep the bytes on disk. A project
  that needs LF commits a `.gitattributes` line such as `*.sh text eol=lf`, and the snapshot follows
  it. Step 4d of `windows-smoke` passes when the bytes fit the clone's `core.autocrlf`.
  With `core.autocrlf=true`, `lf.txt` arrived with CRLF and
  `crlf.txt` byte for byte; with `false`, both arrived byte for byte. `run.sh` arrived as mode
  100644, not 100755, because `core.filemode` is `false`. `link-to-lf` arrived as a real
  symlink (`core.symlinks=true` on the runner).
- **Dashboard on native Windows:** `npx @overdeck/core` starts the server and its API answers,
  but every page returns 404, because the static root is built from a URL path
  ([#4420](https://github.com/eltmon/overdeck/issues/4420)). Starting a conversation fails
  with "Terminal backend 'herdr' is selected but unavailable: … Run `pan install` … or set
  terminal.backend: tmux in ~/.overdeck/config.yaml". Whether `pan install` provides Herdr
  on Windows was not tested.

To check a fix, run the workflow again (Actions → windows-smoke → Run workflow). Otherwise it
runs only on a pull request that changes one of its paths, such as `scripts/windows-smoke/**`; see
[BUILD.md](BUILD.md#when-the-windows-and-desktop-workflows-run). The fixture builder, the two
probes and the summarizer live in `scripts/windows-smoke/`; the step catalogue and results schema are in
`.pan/drafts/PAN-4331.md`.
