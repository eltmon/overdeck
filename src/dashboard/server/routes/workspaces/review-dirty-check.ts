/**
 * The review door's dirty-tree check, extracted from review-pipeline.ts.
 *
 * Reviewers only see committed HEAD, so a review request on a tree with
 * uncommitted tracked changes is refused. PAN-5881: the check runs in every
 * member repo root (`resolveWorkspaceRepoRoots`), because a polyrepo workspace
 * path is the wrapper directory, which is not a git repository. The caller
 * passes how to read a member's status (local, or over fly ssh), so this
 * module does not import ../workspaces.js, which imports review-pipeline.ts.
 *
 * PAN-5925: requests Overdeck makes itself (the resumed dispatch, and
 * deacon-lite's re-request when it carries the internal token) do not count
 * an uncommitted change to the issue's own continue file
 * (`overdeckContinueFilePath`) as dirt: Overdeck writes it, and no review
 * input reads it. Every other path still blocks, other `.pan/` files
 * included, because review inputs such as the spec are read from the working
 * tree. An agent's own request stays strict.
 */
import { exec } from 'node:child_process';
import { promisify } from 'node:util';

import { overdeckContinueFilePath } from '../../../../lib/cloister/bookkeeping-paths.js';
import { resolveWorkspaceRepoRoots } from '../../../../lib/project-repos.js';

const execAsync = promisify(exec);

export const TREE_STATUS_CMD = 'git status --porcelain -uno';

/** Prints `TREE_STATUS_CMD` for a repo dir; throws when it cannot. */
export type TreeStatusReader = (dir: string) => Promise<string>;

export const readLocalTreeStatus: TreeStatusReader = async (dir) =>
  (await execAsync(TREE_STATUS_CMD, { cwd: dir, encoding: 'utf-8' })).stdout;

/** The first member repo that blocks review, and why. */
type TreeBlocker =
  | { dir: string; state: 'dirty' }
  | { dir: string; state: 'unreadable'; detail: string };

/** One line from a failed command: its stderr when there is one, else its message. */
function firstErrorLine(err: unknown): string {
  const stderr = (err as { stderr?: unknown } | null)?.stderr;
  const text = typeof stderr === 'string' && stderr.trim()
    ? stderr
    : err instanceof Error ? err.message : String(err);
  return text.trim().split('\n')[0] ?? '';
}

/**
 * Undo git's C-style path quoting (`core.quotePath`): a path with a quote,
 * backslash, control or non-ASCII byte is printed as `"..."` with `\"`,
 * `\\`, `\t`, `\n` and three-digit octal escapes. Returns null for any
 * escape this does not know, so the caller treats the entry as blocking.
 */
function unquoteGitPath(raw: string): string | null {
  if (!raw.startsWith('"')) return raw;
  if (raw.length < 2 || !raw.endsWith('"')) return null;
  const body = raw.slice(1, -1);
  const bytes: number[] = [];
  const simple: Record<string, number> = { '"': 0x22, '\\': 0x5c, a: 0x07, b: 0x08, f: 0x0c, n: 0x0a, r: 0x0d, t: 0x09, v: 0x0b };
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!;
    if (ch !== '\\') {
      bytes.push(...Buffer.from(ch, 'utf8'));
      continue;
    }
    const next = body[i + 1];
    if (next === undefined) return null;
    if (/[0-7]/.test(next)) {
      const octal = body.slice(i + 1, i + 4);
      if (!/^[0-7]{3}$/.test(octal)) return null;
      bytes.push(Number.parseInt(octal, 8));
      i += 3;
    } else if (next in simple) {
      bytes.push(simple[next]!);
      i += 1;
    } else {
      return null;
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

/**
 * PAN-5925: the paths one `git status --porcelain` line names — both sides of
 * a rename or copy (`R  old -> new`). Returns null for a line this cannot
 * parse with confidence, which the caller treats as blocking. An unquoted
 * path that itself contains ` -> ` splits wrongly, but only into a piece that
 * is not bookkeeping, so the tree still blocks.
 */
export function porcelainLinePaths(line: string): string[] | null {
  if (line.length < 4 || line[2] !== ' ') return null;
  const rest = line.slice(3);
  const isRenameOrCopy = /[RC]/.test(line.slice(0, 2));
  const sides = isRenameOrCopy ? splitRename(rest) : [rest];
  if (!sides) return null;
  const paths = sides.map(unquoteGitPath);
  return paths.every((path): path is string => path !== null && path.length > 0) ? paths : null;
}

function splitRename(rest: string): string[] | null {
  if (rest.startsWith('"')) {
    // A quoted source ends at the first unescaped quote.
    let end = 1;
    while (end < rest.length && rest[end] !== '"') end += rest[end] === '\\' ? 2 : 1;
    const source = rest.slice(0, end + 1);
    const tail = rest.slice(end + 1);
    return tail.startsWith(' -> ') ? [source, tail.slice(' -> '.length)] : null;
  }
  const arrow = rest.indexOf(' -> ');
  return arrow < 0 ? null : [rest.slice(0, arrow), rest.slice(arrow + ' -> '.length)];
}

/** Unmerged (conflict) entries: `DD AU UD UA DU AA UU`. */
const UNMERGED_STATUS = /^(DD|AU|UD|UA|DU|AA|UU)$/;

/**
 * PAN-5925: whether `git status --porcelain` output names any change other
 * than the issue's own continue file (`overdeckContinueFilePath`). Each line
 * is judged on its own; a line that cannot be parsed, a conflict entry, or a
 * rename with another path on either side blocks. Lines are split before any
 * trimming, because the status column of an unstaged change is a leading
 * space (` M .pan/continues/PAN-1.xbrief.json`).
 */
export function hasChangesBeyondContinueFile(status: string, issueId: string): boolean {
  const continueFile = overdeckContinueFilePath(issueId);
  for (const line of status.split('\n')) {
    const entry = line.replace(/\r$/, '');
    if (!entry.trim()) continue;
    if (UNMERGED_STATUS.test(entry.slice(0, 2))) return true;
    const paths = porcelainLinePaths(entry);
    if (!paths || !paths.every((path) => path === continueFile)) return true;
  }
  return false;
}

/**
 * `failClosed` (PAN-4622): an unreadable tree, or repo roots that cannot be
 * resolved, block review; without it they are skipped as clean.
 * `ignoreContinueFile` (PAN-5925): an uncommitted change to the issue's own
 * continue file does not count as dirt; any other change still does.
 */
async function findTreeBlocker(
  issueId: string,
  workspacePath: string,
  readStatus: TreeStatusReader,
  failClosed: boolean,
  ignoreContinueFile = false,
): Promise<TreeBlocker | null> {
  let roots: ReturnType<typeof resolveWorkspaceRepoRoots>;
  try {
    roots = resolveWorkspaceRepoRoots(issueId, workspacePath);
  } catch (err) {
    return failClosed
      ? { dir: workspacePath, state: 'unreadable', detail: `could not resolve its repo roots: ${firstErrorLine(err)}` }
      : null;
  }
  for (const root of roots) {
    try {
      const status = await readStatus(root.dir);
      const dirty = ignoreContinueFile ? hasChangesBeyondContinueFile(status, issueId) : Boolean(status.trim());
      if (dirty) return { dir: root.dir, state: 'dirty' };
    } catch (err) {
      if (failClosed) return { dir: root.dir, state: 'unreadable', detail: firstErrorLine(err) };
    }
  }
  return null;
}

export function getDirtyWorkspaceErrorForReviewRequestStatus(
  status: string,
  workspacePath: string,
): string | null {
  // PAN-3917: there is no state plane in the workspace any more — `.pan/` is
  // tracked repo content the agent commits itself (FR-2). So any dirt is the
  // agent's uncommitted work, and reviewers only ever see committed HEAD.
  // PAN-5925: this strict reading is the agent's door. Requests Overdeck makes
  // itself (the resumed dispatch, deacon-lite's re-request) skip only the
  // issue's own continue file, through `hasChangesBeyondContinueFile`.
  if (!status.trim()) {
    return null;
  }

  return dirtyHint(workspacePath);
}

function dirtyHint(dir: string): string {
  return `Workspace has uncommitted changes. Commit the changes, explicitly discard them, or surface them to the operator before requesting review:\ncd ${dir}\ngit status`;
}

/**
 * The door's refusal text: names the blocking member, with the fix for dirt.
 * `ignoreContinueFile` (PAN-5925) is for requests Overdeck makes itself
 * (deacon-lite's re-request with the internal token); an agent's own request
 * stays strict.
 */
export async function getDirtyWorkspaceErrorForReviewRequest(
  issueId: string,
  workspacePath: string,
  readStatus: TreeStatusReader,
  options: { failClosed?: boolean; ignoreContinueFile?: boolean } = {},
): Promise<string | null> {
  const blocker = await findTreeBlocker(issueId, workspacePath, readStatus, options.failClosed ?? false, options.ignoreContinueFile ?? false);
  if (!blocker) return null;
  return blocker.state === 'dirty'
    ? dirtyHint(blocker.dir)
    : `Could not read the working tree at ${blocker.dir}: ${blocker.detail}`;
}

/**
 * The resumed dispatch's fail-closed check (PAN-4622), as the one-line reason
 * `confirmResumedDispatch` journals: the member path and its state.
 * PAN-5925: an uncommitted change to the issue's own continue file is not
 * dirt here. Overdeck writes it itself (a resume appends to
 * `.pan/continues/<issue>.xbrief.json`), and no review input reads it.
 */
export async function getResumeDispatchTreeReason(
  issueId: string,
  workspacePath: string,
  readStatus: TreeStatusReader,
): Promise<string | null> {
  const blocker = await findTreeBlocker(issueId, workspacePath, readStatus, true, true);
  if (!blocker) return null;
  return blocker.state === 'dirty'
    ? `uncommitted changes in ${blocker.dir}`
    : `could not read the working tree at ${blocker.dir}: ${blocker.detail}`;
}
