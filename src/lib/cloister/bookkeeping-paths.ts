/**
 * Bookkeeping paths (PAN-4618, PAN-5356): repository paths that hold pipeline
 * bookkeeping — `.pan/**` plan, task and backlog state, and
 * `.overdeck/memory/**` curated facts — and never code.
 *
 * `BOOKKEEPING_PATH_GLOBS` is the one list. CI's `paths-ignore` in
 * `.github/workflows/ci.yml` must equal it (YAML cannot import a constant, so
 * `tests/unit/lib/cloister/bookkeeping-paths.test.ts` fails when the two
 * drift), and the merge-train reconciler uses it to keep a batch whose base
 * moved only by bookkeeping commits. The polyrepo merge door and the
 * reviewed-repo pre-sync commit (PAN-5814) accept a narrower set:
 * `isReviewFreeBookkeepingPath` and `pathsNeedingReview`.
 *
 * A leaf module: no imports, so any layer can share it. PAN-5925: it also
 * holds the `git status --porcelain` parser behind
 * `hasChangesBeyondContinueFile`, shared by the review door and the PR-head
 * sync.
 */

/** CI `paths-ignore` globs. Each one is `<dir>/**`, which matches every path under `<dir>/`. */
export const BOOKKEEPING_PATH_GLOBS = ['.pan/**', '.overdeck/memory/**'] as const;

const BOOKKEEPING_PREFIXES = BOOKKEEPING_PATH_GLOBS.map((glob) => glob.slice(0, -'**'.length));

/** True when a repo-relative path (as `git log --name-only` prints it) is bookkeeping. */
export function isBookkeepingPath(path: string): boolean {
  return BOOKKEEPING_PREFIXES.some((prefix) => path.startsWith(prefix));
}

/**
 * PAN-6114: whether `git diff --name-only -z <pushed>..<local>` output names only
 * bookkeeping. False for no paths: an empty commit is a deliberate push.
 */
export function isBookkeepingOnlyDiff(stdoutZ: string): boolean {
  const paths = stdoutZ.split('\0').filter(Boolean);
  return paths.length > 0 && paths.every(isBookkeepingPath);
}

/**
 * PAN-5925: the one tracked file Overdeck itself leaves uncommitted in a
 * workspace — the issue's continue file, which `resumeAgent` appends a
 * `resume` entry to — as a repo-relative path. Requests Overdeck makes itself
 * (the resumed review dispatch, deacon-lite's re-request) do not count it as
 * dirt. The reviewers never read it from the working tree: the review
 * manifest, reviewer prompts and plan lookups read `.pan/specs`. One reader
 * does: the test agent's prompt (`test-agent-queue.ts`) points it at this
 * file for checklist state. That is harmless, because the file is
 * review-free bookkeeping the agent could commit as it is anyway, so leaving
 * it uncommitted grants nothing a commit would not. Must match
 * `continueStatePath` in `xbrief/continue-state.ts`.
 */
export function overdeckContinueFilePath(issueId: string): string {
  return `.pan/continues/${issueId.toUpperCase()}.xbrief.json`;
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

/** Split `git log --name-only --format=` / `git diff --name-only` output into paths. */
export function parseGitPathList(stdout: string): string[] {
  return stdout.split('\n').map((line) => line.trim()).filter(Boolean);
}

/**
 * A move of main from the base a batch was assembled on to the current head.
 * `batchBranch`, when given, is the batch's `uat/**` branch: the move must also
 * not touch any file that branch changes.
 */
export interface BaseMove {
  fromSha: string;
  toSha: string;
  batchBranch?: string;
}

/**
 * The decision behind a base move, from the paths each commit in the move
 * touched and the files the batch changes. A batch may keep its base only when
 * every touched path is bookkeeping and none of them is a file the batch also
 * changes — that overlap is exactly what promote refuses as `stale-base`, and a
 * kept batch it refuses would never be rebuilt.
 */
export function isBookkeepingOnlyMove(touchedPaths: readonly string[], batchFiles: readonly string[] = []): boolean {
  if (!touchedPaths.every(isBookkeepingPath)) return false;
  const batch = new Set(batchFiles);
  return !touchedPaths.some((path) => batch.has(path));
}

/**
 * PAN-5814: bookkeeping prefixes the merge door does not let past a review.
 * Agents read these as instructions or they choose what agents load:
 * `.pan/skills/**` is synced into harness skill directories,
 * `.pan/skill-overrides/**` selects per-issue skills, `.pan/context/**`
 * holds the project context layer's fallback, and `.overdeck/memory/**` is
 * rendered into every managed launch. A commit touching them above a
 * reviewed head needs a new review. They match case-insensitively (a
 * case-insensitive filesystem treats `.pan/Skills` as `.pan/skills`), and
 * the bare folder name matches too (a file or link named `.pan/skills`).
 */
export const REVIEW_REQUIRED_BOOKKEEPING_PREFIXES = ['.pan/skills/', '.pan/skill-overrides/', '.pan/context/', '.overdeck/memory/'] as const;

/** True when a path is under one of the `REVIEW_REQUIRED_BOOKKEEPING_PREFIXES` (or is the bare folder): content agents read, never pipeline exhaust. */
export function isReviewRequiredBookkeepingPath(path: string): boolean {
  const lower = path.toLowerCase();
  return REVIEW_REQUIRED_BOOKKEEPING_PREFIXES.some((prefix) => lower.startsWith(prefix) || lower === prefix.slice(0, -1));
}

/** True when a path may land above a reviewed head without a new review: bookkeeping that agents do not read as instructions. */
export function isReviewFreeBookkeepingPath(path: string): boolean {
  return isBookkeepingPath(path) && !isReviewRequiredBookkeepingPath(path);
}

/** One entry of `git diff-tree|diff --raw -z --no-renames` output. */
export interface RawDiffEntry {
  path: string;
  /** Either side is a submodule pointer (mode 160000). */
  gitlink: boolean;
  /** Either side is a symbolic link (mode 120000): what it points at is not judged by its path. */
  symlink?: boolean;
}

/**
 * Parse `--raw -z --no-renames` output: `:<src mode> <dst mode> <src sha>
 * <dst sha> <status>` then the path, each NUL-terminated. Paths are kept
 * byte for byte (no trimming).
 */
export function parseRawDiffZ(stdout: string): RawDiffEntry[] {
  const tokens = stdout.split('\0');
  const entries: RawDiffEntry[] = [];
  for (let i = 0; i < tokens.length - 1; i += 1) {
    const meta = tokens[i];
    if (!meta.startsWith(':')) continue;
    const path = tokens[i + 1];
    i += 1;
    const [srcMode, dstMode] = meta.slice(1).split(' ');
    entries.push({ path, gitlink: srcMode === '160000' || dstMode === '160000', symlink: srcMode === '120000' || dstMode === '120000' });
  }
  return entries;
}

/** The paths of a change that need a new review above a reviewed head: any submodule pointer, any symbolic link, and any path that is not review-free bookkeeping. */
export function pathsNeedingReview(entries: readonly RawDiffEntry[]): string[] {
  return entries.filter((entry) => entry.gitlink || entry.symlink || !isReviewFreeBookkeepingPath(entry.path)).map((entry) => entry.path);
}

/**
 * The submodule pointers (mode 160000) in `git ls-tree -r -z <tree>` or
 * `git ls-files -s -z` output, path → commit. These commands read entries
 * as stored, so no submodule ignore setting (in `.gitmodules` or
 * `.git/config`) and no git version can hide a pointer from them, unlike
 * `diff` output, whose submodule handling varies across git versions.
 */
export function parseGitlinks(stdout: string): Map<string, string> {
  const links = new Map<string, string>();
  for (const entry of stdout.split('\0')) {
    const tab = entry.indexOf('\t');
    if (tab < 0) continue;
    const fields = entry.slice(0, tab).split(' ');
    if (fields[0] !== '160000') continue;
    const sha = fields.find((field) => /^[0-9a-f]{40,64}$/i.test(field));
    if (sha) links.set(entry.slice(tab + 1), sha.toLowerCase());
  }
  return links;
}

/** The submodule paths whose pointer differs between two {@link parseGitlinks} maps, added or removed ones included. */
export function changedGitlinks(from: ReadonlyMap<string, string>, to: ReadonlyMap<string, string>): string[] {
  const paths = new Set([...from.keys(), ...to.keys()]);
  return [...paths].filter((path) => from.get(path) !== to.get(path)).sort();
}
