/**
 * Checkpoint Manager — captures git refs at turn boundaries and computes diffs.
 *
 * Uses hidden refs under `refs/pan/turn/<turnId>` with a temporary git index
 * to capture the full working tree state (including uncommitted changes).
 * All operations use execAsync (never execSync) per CLAUDE.md rules.
 *
 * Mirrors T3Code's CheckpointStore pattern for 1:1 upstream compatibility.
 */

import { execFile } from 'child_process'
import { promisify } from 'util'
import { createHash, randomUUID } from 'crypto'
import { tmpdir } from 'os'
import { join } from 'path'
import { mkdtemp, rm } from 'fs/promises'
import { Effect } from 'effect'
import { CheckpointError, InvalidAgentIdError, VcsError } from '../errors.js'
import { NESTED_LIST_MAX_BUFFER, nestedRepositoryExcludes } from '../git/nested-repositories.js'
import { findFolderToplevel, gitEnvForFolder } from '../git/folder-git.js'
import { execFileOnce, execFileRead, SpawnHelperLostError } from '../spawn-helper/client.js'
import { PAN_RUNTIME_SUBDIRS } from '../state-plane.js'
import { diffOptionArgs, parseNumstatWithStatus, type DiffOptions, type TurnDiffFileChange } from '../diffs/diff-output.js'
import { seedFromOwnIndex, WHOLE_INDEX } from './own-index.js'
import { workingTreeStamp } from './working-tree-stamp.js'

const execFileAsync = promisify(execFile)

/**
 * Every git call here. PAN-6850: an agent may write the `.git` in `cwd`, so git runs pinned to the
 * worktree the registered checkout records (`gitEnvForFolder`); `env` adds to that. A command that only
 * reads starts in the spawn helper (PAN-7253). One that writes must not run twice, so `write` starts it: directly,
 * or for a capture as `gitOfOneTry` says.
 */
const READS = new Set(['cat-file', 'diff', 'diff-files', 'for-each-ref', 'ls-files', 'rev-list', 'rev-parse', 'show'])

interface GitOptions { cwd: string; env?: NodeJS.ProcessEnv; encoding?: 'utf-8'; maxBuffer?: number }

async function git(
  args: string[],
  options: GitOptions,
  write: (file: string, args: string[], options: GitOptions & { encoding: 'utf-8' }) => Promise<{ stdout: string }> = execFileAsync,
): Promise<{ stdout: string }> {
  const pinned = await gitEnvForFolder(options.cwd)
  return (READS.has(args[0]!) ? execFileRead : write)('git', args, {
    ...options,
    encoding: 'utf-8',
    ...(pinned || options.env ? { env: { ...(pinned ?? process.env), ...options.env } } : {}),
  })
}

type CaptureGit = (args: string[], options: GitOptions & { input?: string }) => Promise<{ stdout: string }>

/**
 * The git of one try at a capture (PAN-7387). Its writes start in the spawn helper too, and never twice: a git whose
 * helper died can still run, and hold or change this try's temporary index. So a try that lost the helper is
 * over, and every later git of it is refused. A capture ignores some errors on purpose, and must not go on
 * without the step that was lost.
 */
function gitOfOneTry(): CaptureGit {
  let lost: SpawnHelperLostError | null = null
  return async (args, { input, ...options }) => {
    if (lost) throw lost
    try {
      return await git(args, options, (file, gitArgs, execOptions) => execFileOnce(file, gitArgs, { ...execOptions, input }))
    } catch (error) {
      if (error instanceof SpawnHelperLostError) lost = error
      throw error
    }
  }
}

const CHECKPOINT_REF_PREFIX = 'refs/pan/turn'

// Agent IDs must be alphanumeric + hyphens/underscores to be safe as ref path segments.
const SAFE_AGENT_ID_RE = /^[a-zA-Z0-9_-]+$/
function assertSafeAgentId(agentId: string): void {
  if (!SAFE_AGENT_ID_RE.test(agentId)) {
    throw new Error(`Unsafe agentId for checkpoint ref: ${agentId}`)
  }
}
const CHECKPOINT_AUTHOR_NAME = 'Overdeck'
const CHECKPOINT_AUTHOR_EMAIL = 'overdeck@users.noreply.github.com'

// ─── Non-git capture targets (PAN-3725) ──────────────────────────────────────
//
// Some agent workspaces are not git repositories at all — polyrepo wrapper
// directories that only contain sibling repos, or worktrees whose parent gitdir
// metadata was pruned. Every capture there fails with "fatal: not a git
// repository", and the activity-driven capture path retries on every event,
// which filled the dashboard log with thousands of identical CheckpointErrors.
// The first such failure permanently disables the target for this process; the
// set is in-memory only, so a workspace that later becomes a real repo is
// retried after the next dashboard restart.
const disabledCheckpointTargets = new Set<string>()
const NON_GIT_REPO_RE = /not a git repository/i

/** True when checkpoint capture for this workspace has been disabled. */
export function isCheckpointTargetDisabled(cwd: string): boolean {
  return disabledCheckpointTargets.has(cwd)
}

/** Disable a workspace (once, with one warning) when capture failed for lack of a git repo. */
function noteCheckpointCaptureFailure(cwd: string, cause: unknown): void {
  if (!NON_GIT_REPO_RE.test(String(cause))) return
  if (disabledCheckpointTargets.has(cwd)) return
  disabledCheckpointTargets.add(cwd)
  console.warn(`[checkpoint] Disabled checkpoint capture for ${cwd} — not a git repository`)
}

export function checkpointStateExclusions(): string[] {
  return [
    '.overdeck',
    ...PAN_RUNTIME_SUBDIRS.map((path) => `.pan/${path.slice(0, -1)}`),
    '.pan/continue.json',
    '.pan/spec.vbrief.json',
  ]
}

// ─── Types ────────────────────────────────────────────────────────────────────

export type { TurnDiffFileChange } from '../diffs/diff-output.js'

// ─── Ref helpers ──────────────────────────────────────────────────────────────

function checkpointRef(agentId: string, turnId: string): string {
  return `${CHECKPOINT_REF_PREFIX}/${agentId}/${turnId}`
}

// ─── Core operations ─────────────────────────────────────────────────────────

/**
 * Resolve HEAD commit SHA. Returns null if no commits exist.
 */
async function resolveHeadCommit(cwd: string): Promise<string | null> {
  try {
    const { stdout } = await git(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], {
      cwd,
      encoding: 'utf-8',
    })
    const sha = stdout.trim()
    return sha.length > 0 ? sha : null
  } catch {
    return null
  }
}

/**
 * Resolve a checkpoint ref to its commit SHA. Returns null if not found.
 */
async function resolveCheckpointCommit(cwd: string, agentId: string, turnId: string): Promise<string | null> {
  try {
    const { stdout } = await git(['rev-parse', '--verify', '--quiet', `${checkpointRef(agentId, turnId)}^{commit}`], {
      cwd,
      encoding: 'utf-8',
    })
    const sha = stdout.trim()
    return sha.length > 0 ? sha : null
  } catch {
    return null
  }
}

/** Both commits of a checkpoint diff, in one git (PAN-5972). Throws, naming the missing one, when a ref is gone. */
async function resolveCheckpointPair(cwd: string, agentId: string, fromTurnId: string, toTurnId: string): Promise<{ fromCommit: string; toCommit: string }> {
  const both = await git(['rev-parse', ...[fromTurnId, toTurnId].map((turnId) => `${checkpointRef(agentId, turnId)}^{commit}`)], {
    cwd,
    encoding: 'utf-8',
  }).then(({ stdout }) => stdout.split('\n').filter(Boolean), () => [])
  if (both.length === 2) return { fromCommit: both[0]!, toCommit: both[1]! }
  const fromCommit = await resolveCheckpointCommit(cwd, agentId, fromTurnId)
  const toCommit = await resolveCheckpointCommit(cwd, agentId, toTurnId)
  if (!fromCommit || !toCommit) {
    throw new Error(`Checkpoint ref unavailable for diff: from=${fromTurnId}(${fromCommit}) to=${toTurnId}(${toCommit})`)
  }
  return { fromCommit, toCommit }
}

/**
 * Commits `tree` and points the hidden ref of the checkpoint at the commit. Not once `signal` is aborted: the
 * caller stopped waiting and went on, so the tree can hold what an agent wrote after the moment the id names.
 */
async function commitCheckpoint(git: CaptureGit, cwd: string, agentId: string, turnId: string, tree: string, signal?: AbortSignal): Promise<void> {
  const env: NodeJS.ProcessEnv = {
    GIT_AUTHOR_NAME: CHECKPOINT_AUTHOR_NAME,
    GIT_AUTHOR_EMAIL: CHECKPOINT_AUTHOR_EMAIL,
    GIT_COMMITTER_NAME: CHECKPOINT_AUTHOR_NAME,
    GIT_COMMITTER_EMAIL: CHECKPOINT_AUTHOR_EMAIL,
  }
  const message = `pan checkpoint turnId=${turnId}`
  const { stdout: commitOid } = await git(['commit-tree', tree, '-m', message], { cwd, env })
  const commit = commitOid.trim()
  if (!commit) {
    throw new Error('git commit-tree returned empty commit oid')
  }
  signal?.throwIfAborted()
  await git(['update-ref', checkpointRef(agentId, turnId), commit], { cwd })
}

async function captureCheckpointBody(git: CaptureGit, cwd: string, agentId: string, turnId: string, signal?: AbortSignal): Promise<void> {
  assertSafeAgentId(agentId)
  const tempDir = await mkdtemp(join(tmpdir(), 'pan-checkpoint-'))
  const tempIndex = join(tempDir, `index-${randomUUID()}`)

  try {
    const env: NodeJS.ProcessEnv = { GIT_INDEX_FILE: tempIndex, GIT_LITERAL_PATHSPECS: '0' }
    const onTempIndex = async (args: readonly string[], input?: string): Promise<string> =>
      (await git([...args], { cwd, env, encoding: 'utf-8', maxBuffer: NESTED_LIST_MAX_BUFFER, input })).stdout
    const writeTempIndex = (args: readonly string[], input?: string): Promise<string> => onTempIndex([...WHOLE_INDEX, ...args], input)

    // Seed temp index from HEAD if it exists, with the file times of the worktree's own index where that works.
    if (!(await seedFromOwnIndex(cwd, tempIndex, onTempIndex))) {
      await rm(tempIndex, { force: true })
      try {
        await writeTempIndex(['read-tree', 'HEAD'])
      } catch (error) {
        if (await resolveHeadCommit(cwd)) throw error
      }
    }

    // Stage all working tree changes into temp index.
    // Use --ignore-errors-on-unreadable-file equivalent: if git add -A fails due to a
    // transiently-deleted temp file (agents write and remove .tmp files rapidly),
    // fall back to `git add -u` which only stages changes to already-tracked files.
    // This still captures all meaningful code edits; it just won't add new untracked files
    // if the -A pass fails. Better than dropping the entire checkpoint.
    // PAN-6845: both passes enter a nested repository and run its filters, so leave those out.
    // The excludes need pathspec magic, which an inherited GIT_LITERAL_PATHSPECS would turn off.
    const excludes = await nestedRepositoryExcludes(cwd, onTempIndex)
    try {
      await writeTempIndex(['--no-literal-pathspecs', 'add', '-A', '--', '.', ...excludes])
    } catch {
      await writeTempIndex(['--no-literal-pathspecs', 'add', '-u', '--', '.', ...excludes])
    }

    // Explicitly exclude workspace-only .pan/ artifacts from checkpoints.
    // Per CLAUDE.md's four-artifact model: spec on main is immutable;
    // workspace-side continue state (`.pan/continue.json`) and workspace-side
    // spec (`.pan/spec.vbrief.json`) must never escape the workspace via
    // checkpoint commits. These files are gitignored but may still be tracked
    // on older branches (once tracked, gitignore stops applying). Without this
    // removal, read-tree HEAD copies them into the temp index and they leak
    // into checkpoint commits. When the workspace is later rebased, these files
    // can be dropped as "already upstream", causing the verification gate to
    // lose AC progress (PAN-1215).
    // PAN-7276: `git rm` takes them out one at a time, 1.5 s for this repository's 3,700; this takes them out at once.
    try {
      const listed = await onTempIndex(['ls-files', '-z', '--', ...checkpointStateExclusions()])
      if (listed.includes('\uFFFD')) throw new Error('a name that is not UTF-8 cannot be passed on')
      if (listed) await writeTempIndex(['update-index', '-z', '--force-remove', '--stdin'], listed)
    } catch {
      await writeTempIndex(['rm', '-r', '--cached', '--ignore-unmatch', ...checkpointStateExclusions()]).catch(() => {})
    }

    // Write tree from temp index
    const tree = (await writeTempIndex(['write-tree'])).trim()
    if (!tree) {
      throw new Error('git write-tree returned empty tree oid')
    }

    await commitCheckpoint(git, cwd, agentId, turnId, tree, signal)
  } finally {
    // A git that outlived its helper can still write there. What stays is one temporary index, and no reason to fail.
    await rm(tempDir, { recursive: true, force: true, maxRetries: 3 }).catch((error: unknown) => {
      console.warn(`[checkpoint] Could not remove ${tempDir}: ${error instanceof Error ? error.message : String(error)}`)
    })
  }
}

/** Per folder, the last checkpoint `captureTurnCheckpointBody` took and the state of the working tree before and after it. */
const lastTurnCheckpoints = new Map<string, { stamp: string; ref: string }>()

/**
 * PAN-5972: a turn ends and the next one begins on the same files, and most turns change none. The tree of the
 * folder's last checkpoint is then committed again: 3 gits, where a capture starts up to 14. A message to the agent
 * waits for this, so none of its gits goes through the background limit.
 */
async function captureTurnCheckpointBody(git: CaptureGit, cwd: string, agentId: string, turnId: string, signal?: AbortSignal): Promise<void> {
  assertSafeAgentId(agentId)
  const toplevel = await findFolderToplevel(cwd)
  const readStamp = async (): Promise<string | null> => {
    const state = toplevel && await workingTreeStamp(toplevel, { atOnce: true })
    return state ? createHash('sha256').update(state).digest('hex') : null
  }
  const stamp = await readStamp()
  const last = lastTurnCheckpoints.get(cwd)
  if (stamp && last?.stamp === stamp) {
    try {
      await commitCheckpoint(git, cwd, agentId, turnId, `${last.ref}^{tree}`, signal)
      return
    } catch {
      signal?.throwIfAborted()
      // The last checkpoint was pruned: take one.
    }
  }
  await captureCheckpointBody(git, cwd, agentId, turnId, signal)
  // An edit made during the capture and undone after it is in the tree, but in no later stamp.
  if (stamp && await readStamp() === stamp) lastTurnCheckpoints.set(cwd, { stamp, ref: checkpointRef(agentId, turnId) })
  else lastTurnCheckpoints.delete(cwd)
}

async function deleteCheckpointBody(cwd: string, agentId: string, turnId: string): Promise<void> {
  assertSafeAgentId(agentId)
  try {
    await git(['update-ref', '-d', checkpointRef(agentId, turnId)], {
      cwd,
      encoding: 'utf-8',
    })
  } catch {
    // No-op if ref doesn't exist
  }
}

async function diffCheckpointsBody(
  cwd: string,
  agentId: string,
  fromTurnId: string,
  toTurnId: string,
  filePath?: string,
  options: DiffOptions = {},
): Promise<string> {
  assertSafeAgentId(agentId)
  const { fromCommit, toCommit } = await resolveCheckpointPair(cwd, agentId, fromTurnId, toTurnId)

  const args = ['diff', '--patch', '--minimal', '--no-color', ...diffOptionArgs(options), fromCommit, toCommit]
  if (filePath) args.push('--', filePath)

  const { stdout } = await git(args, { cwd, encoding: 'utf-8', maxBuffer: 50 * 1024 * 1024 })

  return stdout
}

/** The changed files in `--raw --numstat` output. */
function parseRawNumstat(lines: readonly string[]): TurnDiffFileChange[] {
  const numstat: string[] = []
  const nameStatus: string[] = []
  for (const line of lines) {
    if (!line.startsWith(':')) {
      numstat.push(line)
      continue
    }
    // `:<mode> <mode> <sha> <sha> <status>\t<path>[\t<path>]` -> `<status>\t<path>...`
    const tab = line.indexOf('\t')
    const status = line.slice(0, tab === -1 ? undefined : tab).split(' ')[4]
    if (status && tab !== -1) nameStatus.push(`${status}${line.slice(tab)}`)
  }
  return parseNumstatWithStatus(numstat.join('\n'), nameStatus.join('\n'))
}

/** PAN-5972: the changed files between two commits never change, and a turn's row is asked for again and again. */
const FILE_DIFFS_KEPT_MAX = 500
const fileDiffs = new Map<string, readonly TurnDiffFileChange[]>()

async function diffCheckpointFilesBody(
  cwd: string,
  agentId: string,
  fromTurnId: string,
  toTurnId: string,
  options: DiffOptions = {},
): Promise<TurnDiffFileChange[]> {
  assertSafeAgentId(agentId)
  const { fromCommit, toCommit } = await resolveCheckpointPair(cwd, agentId, fromTurnId, toTurnId)

  const key = [cwd, fromCommit, toCommit, ...diffOptionArgs(options)].join('\0')
  const known = fileDiffs.get(key)
  if (known) return known.map((file) => ({ ...file }))

  // Status and line counts in one git: `:<modes> <shas> <status>\t<path>…` lines, then the numstat lines.
  const { stdout } = await git([
    'diff', '--raw', '--numstat', '--no-color', ...diffOptionArgs(options), fromCommit, toCommit,
  ], { cwd, encoding: 'utf-8' })
  const files = parseRawNumstat(stdout.split('\n'))
  if (fileDiffs.size >= FILE_DIFFS_KEPT_MAX) fileDiffs.clear()
  fileDiffs.set(key, files)
  return files.map((file) => ({ ...file }))
}

async function listCheckpointsBody(cwd: string, agentId: string): Promise<string[]> {
  assertSafeAgentId(agentId)
  const { stdout } = await git([
    'for-each-ref', '--format=%(refname:strip=4)', `${CHECKPOINT_REF_PREFIX}/${agentId}/`,
  ], { cwd, encoding: 'utf-8' })
  return stdout.split('\n').filter(Boolean).sort()
}

export interface CheckpointSummary {
  turnId: string
  /** Committer date, ISO 8601 (same as `git log -1 --format=%cI`). */
  completedAt: string
  files: TurnDiffFileChange[]
  /** Absolute, 1-based. */
  checkpointTurnCount: number
}

const OBJECT_ID_LINE_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

/**
 * PAN-6151: an agent's newest `maxRetained` turn summaries in two git spawns:
 * one `for-each-ref` for every checkpoint's sha and committer date, and one
 * `diff-tree --stdin` for the file changes of every retained consecutive pair.
 * The first-ever checkpoint has no predecessor, so its `files` are empty.
 * A failed listing throws (not a git repo); a failed diff leaves every pair
 * with empty `files`.
 */
export async function readCheckpointSummaries(
  cwd: string,
  agentId: string,
  maxRetained: number,
): Promise<CheckpointSummary[]> {
  assertSafeAgentId(agentId)
  const { stdout: refs } = await git([
    'for-each-ref',
    '--format=%(refname:strip=4)%09%(objectname)%09%(committerdate:iso-strict)',
    `${CHECKPOINT_REF_PREFIX}/${agentId}/`,
  ], { cwd, encoding: 'utf-8' })
  const entries: Array<{ turnId: string; sha: string; date: string }> = []
  for (const line of refs.split('\n')) {
    const [turnId, sha, date] = line.split('\t')
    if (!turnId || !sha || !OBJECT_ID_LINE_RE.test(sha)) continue
    entries.push({ turnId, sha, date: date ?? '' })
  }
  // The same order `listCheckpointsBody` returns.
  entries.sort((a, b) => (a.turnId < b.turnId ? -1 : a.turnId > b.turnId ? 1 : 0))

  const retained = entries.length > maxRetained ? entries.slice(-maxRetained) : entries
  const offset = entries.length - retained.length
  const pairs: Array<{ index: number; from: string; to: string }> = []
  retained.forEach((_entry, index) => {
    const abs = offset + index
    if (abs > 0) pairs.push({ index, from: entries[abs - 1]!.sha, to: entries[abs]!.sha })
  })

  const filesByIndex = new Map<number, TurnDiffFileChange[]>()
  if (pairs.length > 0) {
    let stdout = ''
    try {
      // `diff-tree --stdin` reads `<commit> <parent>` and diffs parent -> commit,
      // so `<to> <from>` describes the changes from `from` to `to`.
      const input = pairs.map((pair) => `${pair.to} ${pair.from}`).join('\n') + '\n'
      const pinned = await gitEnvForFolder(cwd)
      ;({ stdout } = await execFileRead('git', ['diff-tree', '--stdin', '--always', '-r', '-M', '--raw', '--numstat', '--no-color'], {
        cwd,
        encoding: 'utf-8',
        maxBuffer: 50 * 1024 * 1024,
        input,
        ...(pinned ? { env: pinned } : {}),
      }))
    } catch {
      stdout = ''
    }
    // Blocks arrive in pair order, each opened by its commit id; a pair git
    // could not diff prints no block and keeps empty `files`.
    let cursor = 0
    let current: { index: number; lines: string[] } | null = null
    const close = (): void => {
      if (!current) return
      filesByIndex.set(current.index, parseRawNumstat(current.lines))
      current = null
    }
    for (const line of stdout.split('\n')) {
      if (OBJECT_ID_LINE_RE.test(line)) {
        close()
        let found = cursor
        while (found < pairs.length && pairs[found]!.to !== line) found += 1
        if (found < pairs.length) {
          current = { index: pairs[found]!.index, lines: [] }
          cursor = found + 1
        }
        continue
      }
      current?.lines.push(line)
    }
    close()
  }

  return retained.map((entry, index) => {
    const abs = offset + index
    return {
      turnId: entry.turnId,
      completedAt: entry.date || new Date().toISOString(),
      files: abs === 0 ? [] : filesByIndex.get(index) ?? [],
      checkpointTurnCount: abs + 1,
    }
  })
}

/** Delete all checkpoint refs for a set of agent IDs. */
export async function pruneCheckpointRefsForAgents(cwd: string, agentIds: string[]): Promise<number> {
  // Multi-repo projects (e.g. MYN) have a projectPath that is a plain folder of
  // repos, not a git repo itself. Checkpoint refs can only live in a git repo,
  // so a non-git cwd means there is nothing to prune.
  try {
    await git(['rev-parse', '--git-dir'], { cwd, encoding: 'utf-8' })
  } catch {
    console.log(`[checkpoint] ${cwd} is not a git repository — no checkpoint refs to prune`)
    return 0
  }
  let totalRefs = 0
  for (const agentId of agentIds) {
    assertSafeAgentId(agentId)
    const turns = await Effect.runPromise(listCheckpoints(cwd, agentId))
    if (turns.length === 0) continue
    for (const turnId of turns) {
      await Effect.runPromise(deleteCheckpoint(cwd, agentId, turnId))
    }
    console.log(`[checkpoint] Pruned ${turns.length} ref(s) for agent ${agentId}`)
    totalRefs += turns.length
  }
  if (totalRefs === 0) {
    console.log(`[checkpoint] No checkpoint refs found for agents: ${agentIds.join(', ')}`)
  }
  return totalRefs
}

/** One-time migration: delete legacy unscoped checkpoint refs. */
export async function deleteLegacyCheckpointRefs(cwd: string): Promise<number> {
  try {
    // Old layout: refs/pan/turn/<turnId> — exactly 3 components (strip=3 gives the turnId directly, no slash)
    // New layout: refs/pan/turn/<agentId>/<turnId> — has a slash in strip=3 output
    const { stdout } = await git([
      'for-each-ref', '--format=%(refname)', `${CHECKPOINT_REF_PREFIX}/`,
    ], { cwd, encoding: 'utf-8' })
    const refs = stdout.split('\n').filter(Boolean)
    const legacyRefs = refs.filter(ref => {
      // Count slash components: refs/pan/turn/X has 4 parts; refs/pan/turn/A/B has 5 parts
      return ref.split('/').length === 4
    })
    for (const ref of legacyRefs) {
      try {
        await git(['update-ref', '-d', ref], { cwd, encoding: 'utf-8' })
      } catch {
        // Best-effort
      }
    }
    return legacyRefs.length
  } catch {
    return 0
  }
}

/**
 * Compute unified diff of the workspace against an arbitrary base ref (PAN-4501),
 * optionally ignoring whitespace-only changes (PAN-4503).
 */
export async function diffAgainstBase(cwd: string, baseRef: string, filePath?: string, options: DiffOptions = {}): Promise<string> {
  const args = ['diff', '--patch', '--minimal', '--no-color', ...diffOptionArgs(options), `${baseRef}...HEAD`]
  if (filePath) args.push('--', filePath)
  const { stdout } = await git(args, { cwd, encoding: 'utf-8', maxBuffer: 50 * 1024 * 1024 })
  return stdout
}

/**
 * Get file change summary of the workspace against an arbitrary base ref (PAN-4501),
 * optionally ignoring whitespace-only changes (PAN-4503).
 */
export async function diffAgainstBaseFiles(cwd: string, baseRef: string, options: DiffOptions = {}): Promise<TurnDiffFileChange[]> {
  const [numstatResult, nameStatusResult] = await Promise.all([
    git(['diff', '--numstat', '--no-color', ...diffOptionArgs(options), `${baseRef}...HEAD`], { cwd, encoding: 'utf-8' }),
    git(['diff', '--name-status', '--no-color', `${baseRef}...HEAD`], { cwd, encoding: 'utf-8' }),
  ])

  return parseNumstatWithStatus(numstatResult.stdout, nameStatusResult.stdout)
}

/**
 * The ref naming `branch` in the repository at `cwd`: the local branch when it
 * exists, else origin's remote-tracking branch, else null (PAN-4501).
 */
export async function resolveBaseRef(cwd: string, branch: string): Promise<string | null> {
  for (const ref of [`refs/heads/${branch}`, `refs/remotes/origin/${branch}`]) {
    try {
      await git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { cwd, encoding: 'utf-8' })
      return ref.startsWith('refs/heads/') ? branch : `origin/${branch}`
    } catch {
      // try the next candidate
    }
  }
  return null
}

/** Find the commit SHA at the given timestamp (rev-list --before). */
export async function findCommitAtTime(cwd: string, isoTimestamp: string): Promise<string | null> {
  try {
    const { stdout } = await git([
      'rev-list', '-1', `--before=${isoTimestamp}`, 'HEAD',
    ], { cwd, encoding: 'utf-8' })
    const sha = stdout.trim()
    return sha.length > 0 ? sha : null
  } catch {
    return null
  }
}

/** Diff specific file paths against HEAD. */
export async function diffFilesAgainstHead(cwd: string, filePaths: string[]): Promise<TurnDiffFileChange[]> {
  if (filePaths.length === 0) return []

  // --no-renames + core.quotePath=false: a caller that indexes the result by the
  // input path (getConversationDiffs) would otherwise drop a renamed file and miss
  // non-ASCII paths that git prints quoted by default.
  const [numstatResult, nameStatusResult] = await Promise.all([
    git(['-c', 'core.quotePath=false', 'diff', '--ignore-submodules=dirty', '--no-renames', '--numstat', '--no-color', 'HEAD', '--', ...filePaths], { cwd, encoding: 'utf-8' }),
    git(['-c', 'core.quotePath=false', 'diff', '--ignore-submodules=dirty', '--no-renames', '--name-status', '--no-color', 'HEAD', '--', ...filePaths], { cwd, encoding: 'utf-8' }),
  ])

  return parseNumstatWithStatus(numstatResult.stdout, nameStatusResult.stdout)
}

/** Patch diff since a given base commit. */
export async function diffPatchSinceCommit(
  cwd: string,
  baseCommit: string,
  filePath?: string,
  options: DiffOptions = {},
): Promise<string> {
  const args = ['diff', '--ignore-submodules=dirty', '--patch', '--minimal', '--no-color', ...diffOptionArgs(options), baseCommit]
  if (filePath) args.push('--', filePath)
  const { stdout } = await git(args, { cwd, encoding: 'utf-8', maxBuffer: 50 * 1024 * 1024 })
  return stdout
}

/** Patch diff for specific file paths against HEAD. */
export async function diffPatchFilesAgainstHead(
  cwd: string,
  filePaths: string[],
  options: DiffOptions = {},
): Promise<string> {
  if (filePaths.length === 0) return ''
  const { stdout } = await git([
    'diff', '--ignore-submodules=dirty', '--patch', '--minimal', '--no-color', ...diffOptionArgs(options), 'HEAD', '--', ...filePaths,
  ], { cwd, encoding: 'utf-8', maxBuffer: 50 * 1024 * 1024 })
  return stdout
}

// ─── Effect API ──────────────────────────────────────────────────────────────
//
// The exported checkpoint operations: Effect programs over the private Promise
// implementations above, with failures mapped to CheckpointError /
// InvalidAgentIdError / VcsError so callers can narrow via Effect.catchTag.

function assertSafeAgentIdProgram(agentId: string): Effect.Effect<void, InvalidAgentIdError> {
  return SAFE_AGENT_ID_RE.test(agentId)
    ? Effect.void
    : Effect.fail(new InvalidAgentIdError({ agentId }))
}

/** Capture a checkpoint at the current working tree state. */
export function captureCheckpoint(cwd: string, agentId: string, turnId: string): Effect.Effect<void, CheckpointError | InvalidAgentIdError> {
  return captureWith(captureCheckpointBody, cwd, agentId, turnId)
}

/** `captureCheckpoint` for a turn snapshot: cheaper while the folder did not change since its last one. */
export function captureTurnCheckpoint(cwd: string, agentId: string, turnId: string): Effect.Effect<void, CheckpointError | InvalidAgentIdError> {
  return captureWith(captureTurnCheckpointBody, cwd, agentId, turnId)
}

function captureWith(
  capture: typeof captureCheckpointBody,
  cwd: string,
  agentId: string,
  turnId: string,
): Effect.Effect<void, CheckpointError | InvalidAgentIdError> {
  return Effect.gen(function* () {
    yield* assertSafeAgentIdProgram(agentId)
    // Never spawn git again for a workspace already known not to be a git repo.
    if (isCheckpointTargetDisabled(cwd)) return
    yield* Effect.tryPromise({
      try: async (signal) => {
        const tryOnce = (): Promise<void> => capture(gitOfOneTry(), cwd, agentId, turnId, signal)
        try {
          await tryOnce()
        } catch (error) {
          if (!(error instanceof SpawnHelperLostError)) throw error
          signal.throwIfAborted()
          // Once more from the start. A git left from the first try has its own index; if it still sets the ref,
          // then to the first try's commit, which is a whole checkpoint too.
          await tryOnce()
        }
      },
      catch: (cause) => {
        noteCheckpointCaptureFailure(cwd, cause)
        return new CheckpointError({ agentId, operation: 'capture', message: String(cause), cause })
      },
    })
  })
}

/** Delete a checkpoint ref. No-op if it doesn't exist. */
function deleteCheckpoint(
  cwd: string,
  agentId: string,
  turnId: string,
): Effect.Effect<void, InvalidAgentIdError> {
  return Effect.gen(function* () {
    yield* assertSafeAgentIdProgram(agentId)
    yield* Effect.promise(() => deleteCheckpointBody(cwd, agentId, turnId))
  })
}

/** Compute unified diff between two checkpoints. */
export function diffCheckpoints(
  cwd: string,
  agentId: string,
  fromTurnId: string,
  toTurnId: string,
  filePath?: string,
  options: DiffOptions = {},
): Effect.Effect<string, CheckpointError | InvalidAgentIdError> {
  return Effect.gen(function* () {
    yield* assertSafeAgentIdProgram(agentId)
    return yield* Effect.tryPromise({
      try: () => diffCheckpointsBody(cwd, agentId, fromTurnId, toTurnId, filePath, options),
      catch: (cause) =>
        new CheckpointError({ agentId, operation: 'diff', message: String(cause), cause }),
    })
  })
}

/** Get file change summary between two checkpoints. */
export function diffCheckpointFiles(
  cwd: string,
  agentId: string,
  fromTurnId: string,
  toTurnId: string,
  options: DiffOptions = {},
): Effect.Effect<TurnDiffFileChange[], CheckpointError | InvalidAgentIdError> {
  return Effect.gen(function* () {
    yield* assertSafeAgentIdProgram(agentId)
    return yield* Effect.tryPromise({
      try: () => diffCheckpointFilesBody(cwd, agentId, fromTurnId, toTurnId, options),
      catch: (cause) =>
        new CheckpointError({ agentId, operation: 'diff-files', message: String(cause), cause }),
    })
  })
}

/** Get the list of checkpoint turn IDs for a workspace. */
export function listCheckpoints(
  cwd: string,
  agentId: string,
): Effect.Effect<string[], InvalidAgentIdError> {
  return Effect.gen(function* () {
    yield* assertSafeAgentIdProgram(agentId)
    return yield* Effect.promise(() => listCheckpointsBody(cwd, agentId))
  })
}
