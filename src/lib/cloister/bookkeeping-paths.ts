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
 * A leaf module: no imports, so any layer can share it.
 */

/** CI `paths-ignore` globs. Each one is `<dir>/**`, which matches every path under `<dir>/`. */
export const BOOKKEEPING_PATH_GLOBS = ['.pan/**', '.overdeck/memory/**'] as const;

const BOOKKEEPING_PREFIXES = BOOKKEEPING_PATH_GLOBS.map((glob) => glob.slice(0, -'**'.length));

/** True when a repo-relative path (as `git log --name-only` prints it) is bookkeeping. */
export function isBookkeepingPath(path: string): boolean {
  return BOOKKEEPING_PREFIXES.some((prefix) => path.startsWith(prefix));
}

/**
 * PAN-5925: the one tracked file Overdeck itself leaves uncommitted in a
 * workspace — the issue's continue file, which `resumeAgent` appends a
 * `resume` entry to — as a repo-relative path. Requests Overdeck makes itself
 * (the resumed review dispatch, deacon-lite's re-request) do not count it as
 * dirt. No review input reads it from the working tree: the review manifest,
 * reviewer prompts and plan lookups read `.pan/specs`, never `.pan/continues`.
 * Must match `continueStatePath` in `xbrief/continue-state.ts`.
 */
export function overdeckContinueFilePath(issueId: string): string {
  return `.pan/continues/${issueId.toUpperCase()}.xbrief.json`;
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
