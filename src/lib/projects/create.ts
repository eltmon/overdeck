/**
 * Shared project-creation core (PAN-3836 WI-1).
 *
 * `pan project clone` / `pan project add` / `pan project new` and the dashboard's project
 * registry routes must resolve an operator's creation intent through literally
 * the same code, so the dialog's resolve-before-create preview can never
 * disagree with what confirming actually does.
 *
 * Two functions, deliberately split along the write boundary:
 *
 *   - `resolveProjectCreateIntent()` — resolution and validation only. It
 *     checks remote reachability (for clone/existing), detects the git remote,
 *     default branch, and proposed issue_prefix; it writes nothing and spawns
 *     no mutating git command, so it is safe to call on every keystroke. Invalid
 *     input comes back as `findings`, never as a throw, so a UI can render each
 *     problem against the field that caused it.
 *   - `performProjectCreate()` — the writes: the optional clone/init, optional
 *     .gitignore worktrees/ addition, project registration with auto-detected
 *     fields (remote, tracker, issue_prefix), and the main workspace creation.
 *
 * This module never reads the ambient working directory. A browser request has
 * none, so the caller passes explicit `parentDir` or `path`; when either is
 * invalid, that surfaces as a `findings`, never a guess.
 *
 * Filesystem work here is asynchronous. Resolution runs on the dashboard's single
 * event loop once per settled keystroke, so a sync `statSync`/`readFileSync` on a
 * slow or network-mounted path would stall unrelated HTTP, WebSocket and terminal
 * traffic (PAN-3330 review). The two exceptions are the registry and workspace
 * lookups (`getProjectSync`, `getMainWorkspace`): both are mtime-cached or
 * better-sqlite3 reads against local state, microsecond-scale, and they are the
 * canonical read doors — a parallel async door would be the worse trade.
 *
 * Paths are canonicalized (`realpath` on the nearest existing ancestor) before the
 * home-boundary check and before registration, so a symlink cannot carry a project
 * outside the boundary the dashboard enforces.
 *
 * NOTE: `child_process`/`util` are imported unprefixed (not `node:`) because
 * the CLI suites mock those specifiers to assert the argument-vector spawn.
 * Long-running clones are handed off to a job store with TTL-based cleanup
 * (see Dashboard routes: POST /api/projects returns 202 {jobId} for polling).
 */

import { execFile } from 'child_process';
import { stat, readdir, realpath } from 'fs/promises';
import { join, resolve, dirname, basename, isAbsolute, sep } from 'path';
import { homedir } from 'os';
import { promisify } from 'util';

import { parseRepoUrl } from './repo-url.js';
import { proposeIssuesRepo } from './issues-repo-setup.js';
import { findNestedRepositories, type NestedRepository } from './create-scan.js';
import {
  redactTransportUrl,
  ProjectCreateFailureError,
  type ProjectCreateFailure,
} from './create-errors.js';

// Re-exported so existing importers of the core keep working; the class itself
// lives with the failure taxonomy it carries.
export { ProjectCreateFailureError };
import {
  getProjectSync,
  listProjectsAsync,
  type ProjectConfig,
} from '../projects.js';
import { canonicalJiraSite } from '../tracker/jira-bindings.js';
import { getMainWorkspace } from '../workspaces/resolver.js';
import type { ProjectSetupGaps, ScriptGatesResult } from './setup-gaps.js';

const execFileAsync = promisify(execFile);

export type ProjectCreateMode = 'clone' | 'existing' | 'new';

export type ProjectIntentField = 'url' | 'path' | 'parentDir' | 'name' | 'issuePrefix' | 'jiraSite' | 'issuesRepo';

export type ProjectIntentCode =
  | 'url-invalid'
  | 'remote-unreachable'
  | 'path-not-a-directory'
  | 'path-outside-home'
  | 'target-exists'
  | 'name-invalid'
  | 'project-exists'
  | 'issue-prefix-invalid'
  | 'issue-prefix-taken'
  /** A relative path, or `~otheruser`, from a caller that has no working directory. */
  | 'path-not-absolute'
  /** The path exists but this server cannot stat or read it. */
  | 'path-unreadable'
  /** This exact folder is already registered under this key — open or repair it. */
  | 'project-exists-here'
  /** A `repos` entry is not a repository directly inside a non-git folder. */
  | 'repos-invalid'
  /** The Jira site is not an http(s) URL (PAN-5152). */
  | 'jira-site-invalid'
  /** This project cannot have that tickets repository (PAN-8091). */
  | 'issues-repo-invalid'
  /** GitHub does not show the tickets or the code repository, or did not answer. */
  | 'issues-repo-unreachable';

export interface ProjectIntentFinding {
  field: ProjectIntentField;
  code: ProjectIntentCode;
  message: string;
  detail?: string;
}

export type ProjectNoticeCode =
  | 'using-repository-root'
  /** Another Jira project has the prefix; both will use it (PAN-7807). */
  | 'shares-issue-prefix'
  /** The repository has no remote, so it can stay on this computer (PAN-8021). */
  | 'suggests-stays-local'
  /** Everyone can read the tickets repository (PAN-8091). */
  | 'issues-repo-public';

/** A non-blocking resolve result: the create proceeds, but the operator should know. */
export interface ProjectIntentNotice {
  code: ProjectNoticeCode;
  message: string;
  detail?: string;
}

export interface ProjectCreateInput {
  mode: ProjectCreateMode;
  url?: string;
  path?: string;
  parentDir?: string;
  name?: string;
  issuePrefix?: string;
  homeBoundary: boolean;
  refreshRemote?: boolean;
  homeDir?: string;
  /**
   * Child folder names of a non-git `existing` path to register together as one
   * multi-repo (`workspace.type: polyrepo`) project. Ignored in other modes.
   */
  repos?: string[];
  /** Issue tracker override (PAN-5152): `jira`; every other tracker is detected from the remote. */
  tracker?: 'jira';
  /** Jira site URL for a `tracker: 'jira'` project, e.g. https://acme.atlassian.net. */
  jiraSite?: string;
  /** `owner/repo` of the tickets when it is not the repository of the code (PAN-8091). Ignored with Jira. */
  issuesRepo?: string;
  /** Register the project with `push_policy: never` (PAN-8021). */
  staysLocal?: boolean;
}

/** One repository of a multi-repo project, as registration writes it. */
export interface ProjectWorkspaceRepo {
  /** The repo's name in `workspace.repos[]`: the folder name, slugged. */
  name: string;
  /** Folder relative to the project root. */
  path: string;
  defaultBranch: string | null;
  forge: 'github' | 'gitlab' | null;
}

export interface ResolvedProjectIntent {
  mode: ProjectCreateMode;
  key: string | null;
  name: string;
  path: string | null;
  /**
   * The resolved parent directory, always populated — including before the form
   * has enough input to validate. The UI shows it as a real value rather than a
   * `~/Projects` placeholder the operator would have to guess at (D-4).
   */
  parentDir: string;
  /** The server's home directory, so a browser never has to infer one (D-4). */
  homeDir: string;
  cloneUrl: string | null;
  provider: 'github' | 'gitlab' | null;
  repoSlug: string | null;
  defaultBranch: string | null;
  remoteChecked: boolean;
  isGitRepository: boolean;
  /** Canonical root of the repository containing `path`, when there is one. */
  gitRoot: string | null;
  proposedIssuePrefix: string | null;
  wouldClone: boolean;
  wouldGitInit: boolean;
  willCreateMainWorkspace: boolean;
  /** Set when this exact path is already registered under this key (repair target). */
  registeredKeyAtPath: string | null;
  findings: ProjectIntentFinding[];
  notices: ProjectIntentNotice[];
  /** Repositories directly inside a non-git `existing` folder (≤ 50, by name). */
  nestedRepositories: NestedRepository[];
  /** Set when `repos` selected a multi-repo project; registered as `workspace.repos`. */
  workspaceRepos: ProjectWorkspaceRepo[];
  /** `jira` when the operator chose Jira as the issue tracker (PAN-5152). */
  tracker: 'jira' | null;
  /** The validated Jira site URL, when one was given. */
  jiraSite: string | null;
  /** The checked tickets repository, or null when the tickets are with the code (PAN-8091). */
  issuesRepo: string | null;
  /** The Jira project that already has the prefix, which this one will share (PAN-7807). */
  sharesPrefixWith: string | null;
  /** The repository has no remote at all, so `push_policy: never` fits it (PAN-8021). */
  suggestsStaysLocal: boolean;
  /** The project will be registered with `push_policy: never`. */
  staysLocal: boolean;
}

export interface ProjectCreateProgress {
  phase: string;
  percent: number | null;
}

export interface ProjectCreateHooks {
  onProgress?: (progress: ProjectCreateProgress) => void;
  signal?: AbortSignal;
}

export interface ProjectCreateResult {
  key: string;
  name: string;
  path: string;
  mainWorkspaceId: string;
  /** True when this run wrote a fresh project context layer. */
  seededContextLayer: boolean;
  /** Number of git hooks installed, for the CLI's existing reporting. */
  hooksInstalled: number;
  /**
   * Set when the project root is a linked git worktree: no hooks were installed, and this
   * is the main checkout's hooks dir the worktree shares (PAN-6652). Null otherwise.
   */
  sharedHooksDir: string | null;
  /** PAN-6689: one line per GitHub repo with no CI; absent when there are none. */
  ciWarnings?: string[];
  /** PAN-8059: what the project still needs before an issue can run in it; absent when nothing is missing. */
  setupGaps?: ProjectSetupGaps;
  /** PAN-8059: what happened to the gates that the caller accepted; absent when it accepted none. */
  scriptGates?: ScriptGatesResult;
}


/** Git environment that disables interactive credential prompts. */
export function promptGuardGitEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return {
    ...base,
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: 'true',
    SSH_ASKPASS: 'true',
    GCM_INTERACTIVE: 'never',
    GIT_SSH_COMMAND: base.GIT_SSH_COMMAND ?? 'ssh -o BatchMode=yes',
  };
}

const REMOTE_PROBE_TTL_MS = 60_000;
/**
 * Failed probes expire fast. A 60 s failure memo would pin `remote-unreachable`
 * on a URL that came back a second later, and the operator cannot clear it.
 */
const REMOTE_PROBE_FAILURE_TTL_MS = 5_000;
const REMOTE_PROBE_TIMEOUT_MS = 15_000;

interface RemoteProbeResult {
  ok: boolean;
  defaultBranch?: string | null;
  error?: string;
}

const remoteProbeMemo = new Map<string, { at: number; result: RemoteProbeResult }>();
const remoteProbeInFlight = new Map<string, Promise<RemoteProbeResult>>();

function remoteProbeTtl(result: RemoteProbeResult): number {
  return result.ok ? REMOTE_PROBE_TTL_MS : REMOTE_PROBE_FAILURE_TTL_MS;
}

/** At most this many settled probe results are kept (D-2). */
const REMOTE_PROBE_MAX_ENTRIES = 128;

/**
 * Drop expired entries, then the oldest ones if the memo is still over its cap.
 *
 * The memo is consulted only on the read path, so without this the Map gains a
 * permanent entry per distinct clone URL for the life of a dashboard process
 * that never restarts — and the operator types many distinct URLs.
 */
function pruneRemoteProbeMemo(now: number): void {
  for (const [url, entry] of remoteProbeMemo) {
    if (now - entry.at >= remoteProbeTtl(entry.result)) remoteProbeMemo.delete(url);
  }
  if (remoteProbeMemo.size <= REMOTE_PROBE_MAX_ENTRIES) return;
  const byAge = [...remoteProbeMemo.entries()].sort((a, b) => a[1].at - b[1].at);
  for (const [url] of byAge.slice(0, remoteProbeMemo.size - REMOTE_PROBE_MAX_ENTRIES)) {
    remoteProbeMemo.delete(url);
  }
}

/** Probe a remote repository for its default branch via git ls-remote. Memoized. */
async function probeRemote(
  cloneUrl: string,
  opts: { refresh?: boolean } = {},
): Promise<RemoteProbeResult> {
  pruneRemoteProbeMemo(Date.now());

  const hit = remoteProbeMemo.get(cloneUrl);
  if (!opts.refresh && hit) {
    return hit.result;
  }

  // Coalesce concurrent probes for the same URL onto one child process: two
  // resolves racing on the same field must not each hold a 15 s `git ls-remote`.
  const pending = remoteProbeInFlight.get(cloneUrl);
  if (pending) return pending;

  const run = (async (): Promise<RemoteProbeResult> => {
    let result: RemoteProbeResult;
    try {
      const { stdout } = await execFileAsync(
        'git',
        ['ls-remote', '--symref', '--', cloneUrl, 'HEAD'],
        {
          env: promptGuardGitEnv(),
          timeout: REMOTE_PROBE_TIMEOUT_MS,
          killSignal: 'SIGKILL',
        },
      );
      const match = stdout.match(/^ref:\s+refs\/heads\/(\S+)\s+HEAD$/m);
      result = { ok: true, defaultBranch: match?.[1] ?? null };
    } catch (err) {
      result = { ok: false, error: err instanceof Error ? err.message : String(err) };
    }

    remoteProbeMemo.set(cloneUrl, { at: Date.now(), result });
    return result;
  })();

  remoteProbeInFlight.set(cloneUrl, run);
  try {
    return await run;
  } finally {
    remoteProbeInFlight.delete(cloneUrl);
  }
}

/**
 * Canonicalize a project path the same way resolve does, for callers that must
 * compare identity (recovery, repair) without duplicating the rule.
 */
export const canonicalizeProjectPath = (filePath: string): Promise<string> =>
  canonicalizePath(filePath);

/** Reset the remote probe memo for tests. */
export function __resetRemoteProbeMemoForTests(): void {
  remoteProbeMemo.clear();
  remoteProbeInFlight.clear();
}

/**
 * Canonicalize a path: `realpath` its nearest existing ancestor and re-anchor the
 * not-yet-created tail onto the result.
 *
 * `resolve()` alone is lexical — it collapses `..` but never expands a symlink, so
 * an in-home link pointing outside the tree passes a naive prefix test. The
 * dashboard route this core replaced canonicalized with `realpath` for exactly that
 * reason ("rejects symlink escapes"); that property lives here now. The tail comes
 * from an already-resolved absolute path, so it carries no `.` or `..` segment and
 * cannot walk back out of the canonical ancestor.
 */
export async function canonicalizePath(filePath: string): Promise<string> {
  const abs = resolve(filePath);
  const tail: string[] = [];
  let current = abs;

  for (;;) {
    try {
      const real = await realpath(current);
      return tail.length > 0 ? join(real, ...tail) : real;
    } catch {
      const parent = dirname(current);
      if (parent === current) return abs; // reached the root with nothing existing
      tail.unshift(basename(current));
      current = parent;
    }
  }
}

/** True when an already-canonical path is the home directory or below it. */
async function isWithinHome(canonicalPath: string, home: string): Promise<boolean> {
  const homeReal = await canonicalizePath(home);
  return canonicalPath === homeReal || canonicalPath.startsWith(homeReal + sep);
}

/** Bounded git metadata reads: local, so slow here means something is wrong. */
const GIT_METADATA_TIMEOUT_MS = 5_000;

/**
 * Expand a user-supplied directory against the *server's* home (D-4).
 *
 * A browser has no idea what `~` means on the machine that will hold the
 * repository, so expansion happens here and the resolved absolute path goes back
 * to the UI as a real value instead of a placeholder the operator has to guess.
 */
function expandServerPath(raw: string, home: string): { path: string } | { reason: 'tilde-user' } {
  const trimmed = raw.trim();
  if (trimmed === '~') return { path: home };
  if (trimmed.startsWith('~/')) return { path: join(home, trimmed.slice(2)) };
  // `~someone` names another account's home, which this server has no business
  // writing into on the operator's behalf.
  if (trimmed.startsWith('~')) return { reason: 'tilde-user' };
  return { path: trimmed };
}

type PathKind = 'directory' | 'file' | 'missing' | 'blocked-by-file' | 'unreadable';

/**
 * Classify a path so each way of being unusable reads differently (D-11).
 *
 * "Not found" sends the operator to create it; "a file is in the way" and "this
 * server cannot read it" send them somewhere else entirely, and collapsing all
 * three into one message is how a permissions problem gets mistaken for a typo.
 */
async function classifyPath(target: string): Promise<PathKind> {
  try {
    const stats = await stat(target);
    return stats.isDirectory() ? 'directory' : 'file';
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return 'missing';
    // ENOTDIR means an ancestor is a regular file, not that this path is absent.
    if (code === 'ENOTDIR') return 'blocked-by-file';
    return 'unreadable';
  }
}

const PATH_KIND_MESSAGE: Record<Exclude<PathKind, 'directory'>, string> = {
  file: 'That path is a file. Choose a directory.',
  missing: 'Directory not found.',
  'blocked-by-file': 'Part of that path is a file, so it cannot contain a directory.',
  unreadable: 'This server cannot read that path. Check its permissions.',
};

/**
 * The repository root containing `dir`, or null when `dir` is not inside a repo.
 *
 * `rev-parse --show-toplevel` is the only correct check (D-15). `.git` is a
 * *file* in a linked worktree, and a subdirectory of a repository has no `.git`
 * at all — the `.git.isDirectory()` test this replaces called both of those
 * "not a repository", so adding a worktree silently registered a non-Git folder.
 */
async function detectGitRoot(dir: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('git', ['rev-parse', '--show-toplevel'], {
      cwd: dir,
      timeout: GIT_METADATA_TIMEOUT_MS,
      env: promptGuardGitEnv(),
    });
    const root = stdout.trim();
    return root || null;
  } catch {
    return null;
  }
}

/** The origin URL of a repository, or null when it has no origin. */
async function detectOriginUrl(dir: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('git', ['remote', 'get-url', 'origin'], {
      cwd: dir,
      timeout: GIT_METADATA_TIMEOUT_MS,
      env: promptGuardGitEnv(),
    });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

/** True when the repository names no remote at all, under any name. A failed read is no answer. */
async function hasNoRemote(dir: string): Promise<boolean> {
  return execFileAsync('git', ['remote'], { cwd: dir, timeout: GIT_METADATA_TIMEOUT_MS, env: promptGuardGitEnv() })
    .then(({ stdout }) => stdout.trim() === '', () => false);
}

/**
 * The repository's default branch, or null when it genuinely cannot be told.
 *
 * Null matters: writing a guessed `main` into `workspace.default_branch` sends
 * every later workspace at a branch that may not exist.
 */
async function detectDefaultBranch(dir: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'],
      { cwd: dir, timeout: GIT_METADATA_TIMEOUT_MS, env: promptGuardGitEnv() },
    );
    const branch = stdout.trim().replace(/^origin\//, '');
    if (branch) return branch;
  } catch {
    // No origin/HEAD recorded; fall back to whatever is checked out.
  }

  try {
    const { stdout } = await execFileAsync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
      cwd: dir,
      timeout: GIT_METADATA_TIMEOUT_MS,
      env: promptGuardGitEnv(),
    });
    const branch = stdout.trim();
    // A detached HEAD reports the literal string "HEAD"; an unborn branch errors.
    // Both mean unknown.
    return branch && branch !== 'HEAD' ? branch : null;
  } catch {
    return null;
  }
}

/**
 * Validate a multi-repo selection: every entry must be a single folder name
 * directly inside `root` that holds a repository, and no two may slug to the
 * same repo name. Invalid entries become `repos-invalid` findings; the valid
 * ones get their default branch and forge detected, never guessed.
 */
async function resolveWorkspaceRepos(
  root: string,
  entries: string[],
  findings: ProjectIntentFinding[],
): Promise<ProjectWorkspaceRepo[]> {
  const valid: Array<{ entry: string; name: string }> = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    const name = entry.toLowerCase().replace(/[^a-z0-9-]/g, '-');
    const reject = (message: string): void => {
      findings.push({ field: 'path', code: 'repos-invalid', message, detail: entry });
    };
    if (!entry.trim() || /[/\\]/.test(entry) || entry === '.' || entry === '..' || !name.replace(/-/g, '')) {
      reject('Choose folders directly inside this folder.');
      continue;
    }
    try {
      await stat(join(root, entry, '.git'));
    } catch {
      reject(`${entry} is not a Git repository inside this folder.`);
      continue;
    }
    if (seen.has(name)) {
      reject(`Two folders map to the repository name '${name}'.`);
      continue;
    }
    seen.add(name);
    valid.push({ entry, name });
  }

  return Promise.all(
    valid.map(async ({ entry, name }) => {
      const dir = join(root, entry);
      const [defaultBranch, originUrl] = await Promise.all([detectDefaultBranch(dir), detectOriginUrl(dir)]);
      return {
        name,
        path: entry,
        defaultBranch,
        forge: originUrl ? (parseRepoUrl(originUrl)?.provider ?? null) : null,
      };
    }),
  );
}

/**
 * Resolve a project creation intent to a computed preview with findings.
 * Writes nothing; safe to call on every keystroke.
 */
export async function resolveProjectCreateIntent(
  input: ProjectCreateInput,
): Promise<ResolvedProjectIntent> {
  const findings: ProjectIntentFinding[] = [];
  const notices: ProjectIntentNotice[] = [];
  const home = await canonicalizePath(input.homeDir ?? homedir());

  // Defaults are computed before any early return. An empty form still has to
  // show where files would land, and a missing URL is not a reason to hide it.
  let parentDir = join(home, 'Projects');
  if (input.parentDir?.trim()) {
    const expanded = expandServerPath(input.parentDir, home);
    if ('reason' in expanded) {
      findings.push({
        field: 'parentDir',
        code: 'path-not-absolute',
        message: 'Only ~ for your own home directory is supported. Enter an absolute path.',
        detail: input.parentDir,
      });
    } else if (input.homeBoundary && !isAbsolute(expanded.path)) {
      // There is no working directory to be relative to: the request is a browser's.
      findings.push({
        field: 'parentDir',
        code: 'path-not-absolute',
        message: 'Enter an absolute path, for example /home/you/Projects.',
        detail: input.parentDir,
      });
    } else {
      parentDir = resolve(expanded.path);
    }
  }

  const intent: ResolvedProjectIntent = {
    mode: input.mode,
    key: null,
    name: '',
    path: null,
    parentDir,
    homeDir: home,
    cloneUrl: null,
    provider: null,
    repoSlug: null,
    defaultBranch: null,
    remoteChecked: false,
    isGitRepository: false,
    gitRoot: null,
    proposedIssuePrefix: null,
    wouldClone: false,
    wouldGitInit: false,
    willCreateMainWorkspace: false,
    registeredKeyAtPath: null,
    findings,
    notices,
    nestedRepositories: [],
    workspaceRepos: [],
    tracker: input.tracker === 'jira' ? 'jira' : null,
    jiraSite: null,
    issuesRepo: null,
    sharesPrefixWith: null,
    suggestsStaysLocal: false,
    staysLocal: input.staysLocal === true,
  };

  // 1. Mode-specific source validation
  if (input.mode === 'clone') {
    const parsed = input.url ? parseRepoUrl(input.url) : null;
    if (!parsed) {
      findings.push({
        field: 'url',
        code: 'url-invalid',
        message: 'Enter a GitHub or GitLab URL, or owner/repo.',
        detail: input.url,
      });
      return intent;
    }
    intent.cloneUrl = parsed.cloneUrl;
    intent.provider = parsed.provider;
    intent.repoSlug = parsed.slug;
    intent.name = input.name?.trim() || parsed.folderName || '';
    intent.wouldClone = true;
    intent.isGitRepository = true;
  } else if (input.mode === 'existing') {
    const rawPath = input.path?.trim();
    if (!rawPath) {
      findings.push({
        field: 'path',
        code: 'path-not-a-directory',
        message: 'Choose an existing directory.',
        detail: input.path,
      });
      return intent;
    }
    const expanded = expandServerPath(rawPath, home);
    if ('reason' in expanded) {
      findings.push({
        field: 'path',
        code: 'path-not-absolute',
        message: 'Only ~ for your own home directory is supported. Enter an absolute path.',
        detail: rawPath,
      });
      return intent;
    }
    if (!isAbsolute(expanded.path)) {
      findings.push({
        field: 'path',
        code: 'path-not-absolute',
        message: 'Enter an absolute path, for example /home/you/Projects/my-repo.',
        detail: rawPath,
      });
      return intent;
    }
    intent.name = input.name?.trim() || basename(expanded.path);
    // Stashed for step 3, which canonicalizes it alongside the clone/new branch.
    input = { ...input, path: expanded.path };
  } else {
    intent.name = input.name?.trim() ?? '';
    intent.wouldGitInit = true;
    intent.isGitRepository = true;
  }

  // 2. Key
  let key = intent.name.toLowerCase().replace(/[^a-z0-9-]/g, '-');
  if (!key.replace(/-/g, '')) {
    findings.push({
      field: 'name',
      code: 'name-invalid',
      message: 'Name must contain a letter or number.',
      detail: intent.name,
    });
    return intent;
  }
  intent.key = key;

  // 3. Path + home boundary + fs checks
  if (input.mode === 'clone' || input.mode === 'new') {
    // Canonical from here on: the boundary check below and the registration that
    // follows must agree on one path, not on a symlink and its target.
    intent.path = await canonicalizePath(join(parentDir, key));
  } else {
    intent.path = await canonicalizePath(input.path!);
    const kind = await classifyPath(intent.path);
    if (kind !== 'directory') {
      findings.push({
        field: 'path',
        code: kind === 'unreadable' ? 'path-unreadable' : 'path-not-a-directory',
        message: PATH_KIND_MESSAGE[kind],
        detail: intent.path,
      });
      return intent;
    }

    // Git-root detection runs before the already-registered checks so they
    // compare the folder that would actually be registered.
    const root = await detectGitRoot(intent.path);
    if (root) {
      const canonicalRoot = await canonicalizePath(root);
      intent.gitRoot = canonicalRoot;
      // A dotfiles-managed home is a repository too. Snapping ~/Projects to ~
      // would offer to register the whole home directory, so a home root counts
      // as no repository and the folder stays a plain folder.
      if (canonicalRoot !== home) {
        intent.isGitRepository = true;
        if (canonicalRoot !== intent.path) {
          // Snap to the repository root (Orca parity): registering the subfolder
          // would root a second project inside an existing checkout.
          intent.path = canonicalRoot;
          notices.push({
            code: 'using-repository-root',
            message: `Using the repository root ${canonicalRoot}.`,
            detail: canonicalRoot,
          });
          if (!input.name?.trim()) {
            intent.name = basename(canonicalRoot);
            key = intent.name.toLowerCase().replace(/[^a-z0-9-]/g, '-');
            intent.key = key;
          }
        }
      }
    }
  }

  // A project already registered at this exact path is not a duplicate to argue
  // with — it is the same project, and the operator wants to open or repair it.
  const registered = getProjectSync(key);
  if (registered) {
    const registeredPath = await canonicalizePath(registered.path);
    if (registeredPath === intent.path) {
      intent.registeredKeyAtPath = key;
      findings.push({
        field: 'name',
        code: 'project-exists-here',
        message: `This folder is already registered as project '${key}'.`,
        detail: intent.path,
      });
    } else {
      findings.push({
        field: 'name',
        code: 'project-exists',
        message: `Project '${key}' is already registered at ${registeredPath}.`,
        detail: registeredPath,
      });
    }
  }

  // Home boundary check
  if (input.homeBoundary && !(await isWithinHome(intent.path, home))) {
    findings.push({
      field: input.mode === 'existing' ? 'path' : 'parentDir',
      code: 'path-outside-home',
      message: 'Path must be within your home directory.',
      detail: intent.path,
    });
  }

  // Target exists check for clone/new
  if ((input.mode === 'clone' || input.mode === 'new') && intent.path) {
    const kind = await classifyPath(intent.path);
    if (kind === 'file') {
      findings.push({
        field: input.mode === 'clone' ? 'url' : 'name',
        code: 'path-not-a-directory',
        message: 'A file already exists at that destination.',
        detail: intent.path,
      });
    } else if (kind === 'unreadable' || kind === 'blocked-by-file') {
      findings.push({
        field: 'parentDir',
        code: kind === 'unreadable' ? 'path-unreadable' : 'path-not-a-directory',
        message: PATH_KIND_MESSAGE[kind],
        detail: intent.path,
      });
    } else if (kind === 'directory') {
      try {
        const children = await readdir(intent.path);
        if (children.length > 0) {
          findings.push({
            field: input.mode === 'clone' ? 'url' : 'name',
            code: 'target-exists',
            message: 'Target directory already exists and is not empty.',
            detail: intent.path,
          });
        }
      } catch {
        findings.push({
          field: 'parentDir',
          code: 'path-unreadable',
          message: 'This server cannot read the destination. Check its permissions.',
          detail: intent.path,
        });
      }
    }
  }

  // 4. Detection
  if (input.mode === 'clone' && intent.cloneUrl) {
    // Each probe is a real `git ls-remote` child process, so skip it while the form
    // already has something to fix. A half-typed URL never gets this far: the
    // parser rejects an incomplete known-provider path as `url-invalid`.
    if (findings.length === 0) {
      const probe = await probeRemote(intent.cloneUrl, { refresh: input.refreshRemote });
      intent.remoteChecked = true;
      if (probe.ok) {
        intent.defaultBranch = probe.defaultBranch ?? null;
      } else {
        findings.push({
          field: 'url',
          code: 'remote-unreachable',
          message: 'Could not reach the remote repository.',
          detail: probe.error,
        });
      }
    }
  } else if (input.mode === 'existing' && intent.path) {
    if (intent.isGitRepository) {
      const originUrl = await detectOriginUrl(intent.path);
      if (originUrl) {
        const parsedOrigin = parseRepoUrl(originUrl);
        if (parsedOrigin) {
          intent.provider = parsedOrigin.provider;
          intent.repoSlug = parsedOrigin.slug;
        }
      }
      intent.defaultBranch = await detectDefaultBranch(intent.path);
      if (!originUrl && await hasNoRemote(intent.path)) {
        intent.suggestsStaysLocal = true;
        if (!intent.staysLocal) {
          notices.push({
            code: 'suggests-stays-local',
            message: 'This repository has no remote. With push_policy: never the project stays on this computer: Overdeck reviews and merges here and never pushes. Add it with --stays-local, or set the value in projects.yaml later.',
          });
        }
      }
      if (input.repos?.length) {
        findings.push({
          field: 'path',
          code: 'repos-invalid',
          message: 'This folder is already a Git repository; add it as a single project.',
          detail: intent.path,
        });
      }
    } else {
      // A plain folder is a perfectly good project; `new` mode's init is what
      // would turn it into a repository, and existing mode must not do that.
      intent.isGitRepository = false;
      intent.nestedRepositories = await findNestedRepositories(intent.path);
      if (input.repos?.length) {
        intent.workspaceRepos = await resolveWorkspaceRepos(intent.path, input.repos, findings);
      }
    }
  }

  // 5. Issue prefix. Computed whenever a key exists so a prefix problem can open
  // Options even while another field is still being fixed (D-3).
  if (intent.key) {
    // parseIssueId's standard format only matches letters-only prefixes (PAN-4860).
    const proposed = (input.issuePrefix ?? key.toUpperCase().replace(/[^A-Z]/g, '').slice(0, 10)).trim();
    if (!/^[A-Z]{1,10}$/.test(proposed)) {
      findings.push({
        field: 'issuePrefix',
        code: 'issue-prefix-invalid',
        message: 'Issue prefix must be 1 to 10 uppercase letters (A-Z), with no digits.',
        detail: proposed,
      });
    } else {
      intent.proposedIssuePrefix = proposed;
      const projectConfigs = await listProjectsAsync();
      const others = projectConfigs.filter(
        ({ key: otherKey, config }) =>
          otherKey !== key &&
          (config.issue_prefix === proposed || config.issue_prefixes?.includes(proposed)),
      );
      const other = others.find(({ config }) => config.tracker === 'jira') ?? others[0];
      if (other && intent.tracker === 'jira' && other.config.tracker === 'jira') {
        // PAN-7807: tickets of one Jira project can belong to several repositories.
        const site = other.config.jira?.site;
        intent.sharesPrefixWith = other.key;
        intent.notices.push({
          code: 'shares-issue-prefix',
          message: `Project '${other.key}' uses the Jira project ${proposed} too. Each ticket then needs a home project before work can start.`,
          detail: other.key,
        });
        if (input.jiraSite?.trim() && canonicalJiraSite(input.jiraSite) !== canonicalJiraSite(site ?? '')) {
          findings.push({
            field: 'jiraSite',
            code: 'jira-site-invalid',
            message: `Project '${other.key}' uses the Jira project ${proposed} on ${site ?? 'the site from Settings'}. Leave the site empty to use the same one.`,
            detail: input.jiraSite.trim(),
          });
        }
      } else if (other) {
        findings.push({
          field: 'issuePrefix',
          code: 'issue-prefix-taken',
          message: `Issue prefix '${proposed}' is already used by project '${other.key}'; project '${key}' needs a different prefix.`,
          detail: proposed,
        });
      }
    }
  }

  // 5b. Jira site (PAN-5152): optional, but when given it must be an http(s) URL.
  if (intent.tracker === 'jira' && input.jiraSite?.trim() && !intent.sharesPrefixWith) {
    const site = input.jiraSite.trim();
    let valid = false;
    try {
      valid = ['http:', 'https:'].includes(new URL(site).protocol);
    } catch { /* not a URL */ }
    if (valid) intent.jiraSite = site;
    else {
      findings.push({
        field: 'jiraSite',
        code: 'jira-site-invalid',
        message: 'Jira site must be a URL such as https://acme.atlassian.net.',
        detail: site,
      });
    }
  }

  // 5c. Tickets repository (PAN-8091). Last, because it asks GitHub only for a form with nothing to correct.
  if (input.issuesRepo?.trim() && intent.key && intent.tracker !== 'jira') {
    const registry = Object.fromEntries((await listProjectsAsync()).map(({ key: other, config }) => [other, config]));
    const proposed: ProjectConfig = {
      name: intent.name,
      path: intent.path ?? '',
      ...(intent.proposedIssuePrefix ? { issue_prefix: intent.proposedIssuePrefix } : {}),
      ...(intent.provider && intent.repoSlug ? { tracker: intent.provider, [`${intent.provider}_repo`]: intent.repoSlug } : {}),
      ...(intent.staysLocal ? { push_policy: 'never' } : {}),
      ...(input.repos?.length ? { workspace: { type: 'polyrepo' } } : {}),
    };
    const { value, finding, warning } = await proposeIssuesRepo(registry, intent.key, proposed, input.issuesRepo, {
      mayAskGitHub: findings.length === 0,
      fresh: input.refreshRemote === true,
    });
    intent.issuesRepo = value;
    if (finding) findings.push({ field: 'issuesRepo', ...finding });
    if (warning) notices.push({ code: 'issues-repo-public', message: warning });
  }

  // 6. willCreateMainWorkspace
  if (intent.key) {
    intent.willCreateMainWorkspace = getMainWorkspace(intent.key) === null;
  }

  return intent;
}

/**
 * The public projection of a resolved intent.
 *
 * `cloneUrl` is the operator's exact transport URL, which may carry credentials
 * (`https://user:token@host/repo.git`). The core needs it verbatim to hand to
 * git; nothing outside the server does. Every surface that serializes an intent —
 * the resolve route, the create route, the CLI's dry-run document — sends this
 * instead, so there is one place to get the redaction right rather than one per
 * caller.
 */
export type PublicProjectIntent = Omit<ResolvedProjectIntent, 'cloneUrl'> & {
  cloneUrl: string | null;
};

export function toPublicProjectIntent(intent: ResolvedProjectIntent): PublicProjectIntent {
  return { ...intent, cloneUrl: redactTransportUrl(intent.cloneUrl) };
}
