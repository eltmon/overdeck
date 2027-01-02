/**
 * PAN-5754 D-8: the isolation policy for an isolated Claude Code agent, as pure data.
 *
 * One policy feeds the Claude Code settings file (sandbox + permission deny rules),
 * the write guard hook (`serializePolicy`) and `pan doctor`. Every path is absolute.
 *
 * - `denyRead`: the operator secret set (credentials and Overdeck's databases under
 *   `<OVERDECK_HOME>`, credential files and browser profiles under the home directory) plus the
 *   masked socket dirs and the conversation transcripts of every harness (PAN-7023).
 * - `allowRead`: the owner's own token directory, the ssh files git still needs, and the agent's own
 *   Claude Code project directory, where Claude Code saves tool output too large for a reply.
 * - `allowWrite`: the workspace, `/tmp`, only the data parts of each git common dir and the
 *   agent's own worktree git dir, `logs/`, `tmp/` and the gate admission queue in
 *   `<OVERDECK_HOME>`, the owner's private package cache and `agents.isolation.allow_write`.
 *   Shared package caches, everything else in the home directory and every other entry of
 *   `<OVERDECK_HOME>` stay read-only.
 * - `denyWrite`: everything in `denyRead`, the workspace's `.git` pointer files, `.claude/`,
 *   `.mcp.json`, the same two names in every subdirectory that has them at launch (PAN-6284), and
 *   every git admin file git could act on outside the sandbox.
 * - `maskedSocketDirs`: Herdr, tmux, Overdeck, the user runtime dir, X11 and (unless
 *   `allowDocker`) the Docker socket. Unix sockets are denied altogether unless `allowDocker`.
 * - `mkdirBeforeLaunch` / `createBeforeLaunch`: paths the launcher creates when missing, so a
 *   deny on them is enforced and a server that starts later still lands under its mask.
 */
import { join, sep } from 'node:path';

import { LEGACY_DB_FILENAME } from '../legacy-names.js';
import { OVERDECK_DB_FILENAME } from '../overdeck/paths.js';

export interface IsolationGitDir {
  /** `git rev-parse --git-common-dir`: shared by every worktree of the repository. */
  commonDir: string;
  /** `git rev-parse --git-dir`: the agent's own per-worktree git dir (equal to commonDir for a plain clone). */
  gitDir: string;
  /** The names at the top of the common dir at launch, and under its `worktrees/`. */
  commonEntries?: string[];
  worktreeNames?: string[];
}

export interface IsolationPolicyInput {
  overdeckHome: string;
  homeDir: string;
  workspace: string;
  /** The workspace as it was given, and where it really is. */
  workspaces: string[];
  /** The files that were sent to this session. */
  attachmentsDir: string;
  /** The workspace root and each child repo root (polyrepo); each `<root>/.git` pointer file is write-denied. */
  repoRoots: string[];
  /** The git dirs of every repo root. */
  gitDirs: IsolationGitDir[];
  owner: { kind: 'agent' | 'conversation'; id: string };
  herdrSessionsDir: string;
  tmuxSocketDir: string;
  xdgRuntimeDir: string;
  allowDocker: boolean;
  extraAllowWrite: string[];
  /** This owner's private package cache root (`agentCacheDir`); the shared caches stay read-only. */
  agentCacheDir: string;
  /** Credential files and directories under the home directory that exist at launch (`HOME_SECRET_ENTRIES`). */
  homeSecretPaths: string[];
  /** Secret entries of `<OVERDECK_HOME>` that exist at launch (`OVERDECK_HOME_SECRET_ENTRIES_WHEN_PRESENT`). */
  overdeckSecretPaths: string[];
  /** Files inside a denied home directory the agent still needs (`HOME_ALLOW_READ_ENTRIES`) that exist. */
  homeAllowReadPaths: string[];
  /** Transcript stores that exist at launch: `HOME_TRANSCRIPT_ENTRIES`, and the search index at its default and configured paths. */
  homeTranscriptPaths: string[];
  /** `~/.claude/projects`: one directory of transcripts per working directory. */
  claudeProjectsDir: string;
  /** The directories in `claudeProjectsDir` this agent's own sessions use. */
  ownClaudeProjectDirs: string[];
  /** Every `PROJECT_CONFIG_NAMES` entry below a writable root that exists at launch (`findProjectConfigPaths`). */
  projectConfigPaths: string[];
}

/** The names Claude Code reads project settings, hooks, skills, agents and MCP servers from. */
export const PROJECT_CONFIG_NAMES: readonly string[] = ['.claude', '.mcp.json'];

export interface PlaceholderFile {
  path: string;
  content: string;
}

export interface IsolationPolicy {
  denyRead: string[];
  allowRead: string[];
  /**
   * The one denied root whose exceptions hold for the file tools too. A `Read` deny rule beats any
   * allow, so the renderer denies everything in `root` except `own` instead of `root` itself.
   */
  claudeProjects: { root: string; own: string[] };
  allowWrite: string[];
  denyWrite: string[];
  maskedSocketDirs: string[];
  mkdirBeforeLaunch: string[];
  /**
   * Placeholder files the launcher creates when missing (never overwriting one, never through a
   * symlink), so a write deny on them applies to a real file.
   */
  createBeforeLaunch: PlaceholderFile[];
  /** Unix sockets are denied unless Docker access is allowed (then only the masks apply). */
  allowAllUnixSockets: boolean;
  /** The hosts a sandboxed command may reach. */
  allowedDomains: string[];
  /** The only built-in tools of Claude Code the session has (`--tools`); null for all of them. */
  builtInTools: string[] | null;
  /** Tools of Claude Code that are denied altogether. */
  deniedTools: string[];
  /** When set, the file tools read nothing outside these directories (PAN-8188). */
  readOnlyWithin: string[] | null;
}

/** The operator secret set inside `<OVERDECK_HOME>` (D-8 read deny). */
export const OVERDECK_HOME_SECRET_ENTRIES: readonly string[] = [
  'internal-token',
  'access-tokens.json',
  'account.json',
  'machine-key.json',
  'machine-links.json',
  'ssh-machines.json',
  'credentials',
  'github-app',
  'cliproxy',
  'kimi-cliproxy-home',
  'secrets',
  'vault',
  'certs',
  'browser-profiles',
  'agent-tokens',
  // Files of chat messages, some of which wait for the owner's yes (PAN-7891).
  'chat-files',
  'managed-bot-files',
  // The instructions and notes of managed bots, private ones too, and what each session was told (PAN-8189).
  'managed-bot-memory',
  // Overdeck state: agents reach it through the dashboard API with their scoped token, never the file.
  ...[OVERDECK_DB_FILENAME, LEGACY_DB_FILENAME, 'cache.db'].flatMap((db) => [db, `${db}-wal`, `${db}-shm`]),
];

/**
 * Secrets inside `<OVERDECK_HOME>` that a feature creates on first use, read-denied when present
 * (PAN-6231). They are checked at launch like `HOME_SECRET_ENTRIES`, so no deny names a missing
 * path: the relay certificate and ACME account keys, the web-push private key, the Overdeck
 * browser's profiles and its saved passwords (PAN-6046), the channel bridge tokens, share host tokens, the Sprites token, trigger
 * signing secrets, the speech API key, the userspace Tailscale node key and the transcript
 * archive password.
 */
export const OVERDECK_HOME_SECRET_ENTRIES_WHEN_PRESENT: readonly string[] = [
  // The env file of a home that is not the user's, and any copy beside it (PAN-7850).
  '.overdeck.env*',
  // As ~/.config/glab-cli. `gh` stays readable, as ~/.config/gh: git pushes through it.
  'glab',
  'mcp-relay',
  join('push', 'vapid.json'),
  join('browser', 'profiles'),
  join('browser', 'passwords'),
  'bridge-tokens',
  'shared-sessions.json',
  'sprite-token.json',
  'triggers.json',
  'voice-settings.json',
  join('tailscale', 'state'),
  join('transcript-preservation', 'password'),
  // Conversation text (PAN-7023): the search index, the transcript archive and Antigravity's sessions.
  join('conversations', 'embeddings.db*'),
  'archived-transcripts',
  'antigravity',
  // The approved external agents, and the conversations with them (PAN-8205).
  'a2a',
  // A trial of the first day and one whose removal was interrupted: both can hold sign-ins (PAN-8467).
  'trial',
  'trial-deleting-*',
];

/** Whether `path` is, or is inside, an entry of the two lists above. An entry ending in `*` matches names by prefix. */
export function isOverdeckHomeSecret(path: string, overdeckHome: string): boolean {
  return [...OVERDECK_HOME_SECRET_ENTRIES, ...OVERDECK_HOME_SECRET_ENTRIES_WHEN_PRESENT].some((entry) => {
    if (entry.endsWith('*')) return path.startsWith(join(overdeckHome, entry.slice(0, -1)));
    const root = join(overdeckHome, entry);
    return path === root || path.startsWith(`${root}${sep}`);
  });
}

/** The only writable entries inside `<OVERDECK_HOME>` (D-8 write allow). */
export const OVERDECK_HOME_WRITABLE_ENTRIES: readonly string[] = [
  'logs',
  'tmp',
  join('verification-workers', 'admission'),
];

/**
 * The roots every isolated agent can write, whatever its workspace: `/tmp`, the writable entries
 * of `<OVERDECK_HOME>`, the agent package caches and `allow_write`. `pan doctor` judges the
 * sandbox binaries against these; a launch adds its own workspace and git dirs (`allowWrite`).
 */
export function sharedWritableRoots(overdeckHome: string, extraAllowWrite: readonly string[]): string[] {
  return ['/tmp', ...OVERDECK_HOME_WRITABLE_ENTRIES.map((entry) => join(overdeckHome, entry)), join(overdeckHome, 'agent-caches'), ...extraAllowWrite];
}

/** Flatpak application ids of browsers; each keeps its profile under `~/.var/app/<id>`. */
const FLATPAK_BROWSER_IDS: readonly string[] = [
  'org.mozilla.firefox',
  'com.google.Chrome*',
  'org.chromium.Chromium',
  'io.github.ungoogled_software.ungoogled_chromium',
  'com.brave.Browser',
  'com.microsoft.Edge*',
  'com.vivaldi.Vivaldi',
  'com.opera.Opera',
  'io.gitlab.librewolf-community',
  'app.zen_browser.zen',
];

/** Browser profile directories under `~/Library/Application Support` (macOS). */
const MACOS_BROWSER_SUPPORT_DIRS: readonly string[] = [
  join('Google', 'Chrome*'),
  'Chromium',
  'Firefox',
  'BraveSoftware',
  'Microsoft Edge*',
  'Arc',
  'Vivaldi',
  'com.operasoftware.Opera',
  'librewolf',
  'zen',
];

/**
 * Credentials under the home directory, read-denied when present. A trailing `*` matches
 * sibling directories by prefix (Chrome channels); a `*` anywhere else is not supported.
 * `~/.config/gh` is not here: agents push through the gh credential helper (a documented
 * residual). `~/.git-credentials` is not here either: a git `store` helper reads it to push.
 *
 * A browser profile is a credential store (cookies and saved logins), so every known profile
 * location is listed (PAN-6231): the native, snap and flatpak locations on Linux, the macOS
 * locations, the Overdeck desktop app's own profile and the desktop keyrings that hold the
 * browsers' cookie keys. The list names known locations; a credential kept anywhere else stays
 * readable.
 */
export const HOME_SECRET_ENTRIES: readonly string[] = [
  // Provider keys, tracker tokens and OVERDECK_EVENTS_TOKEN, and any copy beside it (PAN-7023). The
  // settings a sandboxed `pan` needs from it are passed by name (`overdeckEnvSettings`).
  '.overdeck.env*',
  '.ssh',
  '.fly',
  join('.docker', 'config.json'),
  join('.config', 'google-chrome*'),
  join('.config', 'chromium'),
  '.mozilla',
  join('.config', 'mozilla'),
  join('snap', 'firefox', 'common', '.mozilla'),
  join('snap', 'chromium', 'common', 'chromium'),
  // The Brave snap keeps its profile under a revision directory, so its whole data dir is denied.
  join('snap', 'brave'),
  join('.config', 'BraveSoftware'),
  join('.config', 'microsoft-edge*'),
  join('.config', 'vivaldi*'),
  join('.config', 'opera'),
  join('.config', 'opera-beta'),
  join('.config', 'opera-developer'),
  join('.config', 'thorium'),
  '.librewolf',
  '.zen',
  ...FLATPAK_BROWSER_IDS.map((id) => join('.var', 'app', id)),
  ...MACOS_BROWSER_SUPPORT_DIRS.map((dir) => join('Library', 'Application Support', dir)),
  join('Library', 'Cookies'),
  join('Library', 'Safari'),
  join('Library', 'Containers', 'com.apple.Safari'),
  // The Overdeck desktop app (Electron `userData`, named after its `productName`).
  join('.config', 'Overdeck'),
  join('Library', 'Application Support', 'Overdeck'),
  join('.local', 'share', 'keyrings'),
  join('.local', 'share', 'kwalletd'),
  '.aws',
  '.kube',
  join('.config', 'gcloud'),
  '.npmrc',
  join('.config', 'doctl'),
  join('.config', 'glab-cli'),
  '.wrangler',
  join('.config', '.wrangler'),
  join('.config', 'restic'),
  join('.config', 'rclone'),
  '.sentryclirc',
  join('.config', 'sentry'),
  '.gnupg',
  '.codex',
  '.netrc',
  '.pgpass',
  '.pypirc',
  '.vault-token',
  '.password-store',
  '.azure',
  join('.cargo', 'credentials*'),
  join('.gem', 'credentials'),
  join('.terraform.d', 'credentials.tfrc.json'),
  join('.config', 'op'),
  join('.config', 'hub'),
  join('.config', 'hcloud'),
  join('.config', 'netlify'),
  join('.config', 'stripe'),
  join('.config', 'sops'),
  join('.config', 'configstore'),
  join('.local', 'share', 'com.vercel.cli'),
];

/** Files inside a read-denied home directory that git over ssh still needs. */
export const HOME_ALLOW_READ_ENTRIES: readonly string[] = [join('.ssh', 'known_hosts'), join('.ssh', 'config')];

/**
 * Inside a shared git common dir only object, ref and reflog data, and the agent's own
 * worktree dir, stay writable. Claude Code mounts the whole common dir writable when it runs in a
 * linked worktree (P29), so every other top-level entry present at launch (config, HEAD, index,
 * packed-refs, hooks/, info/, …) and every other worktree's dir is denied by name. The shared
 * `config.worktree` is created empty before launch so its deny holds. A deny on a missing path
 * makes it unreadable inside the sandbox, and git probes missing names (`commondir`, `shallow`), so
 * `commondir` gets a `.` placeholder (identity) and is then denied, and no other missing name is
 * denied: a new top-level file stays possible (R-13).
 *
 * A `*.lock` entry is never denied (#6110): it is a host git process's transient lock caught by
 * the launch-time snapshot. Denied by name after git removed it, the sandbox binds over the
 * missing path and leaves an empty read-only file there on the host, and every host git that takes
 * that lock then fails (`could not lock config file`).
 */
export const GIT_COMMON_WRITABLE_ENTRIES: readonly string[] = ['objects', 'refs', 'logs'];
const GIT_WORKTREE_DENIED_ENTRIES: readonly string[] = ['config.worktree', 'commondir', 'gitdir'];

/** A git lock file name (`config.lock`, `index.lock`, `packed-refs.lock`, …): never denied, never created. */
export function isGitLockName(name: string): boolean {
  return name.endsWith('.lock');
}

function unique(paths: string[]): string[] {
  return [...new Set(paths)];
}

export function buildIsolationPolicy(input: IsolationPolicyInput): IsolationPolicy {
  const { overdeckHome } = input;
  const inHome = (entry: string) => join(overdeckHome, entry);

  const secrets = [...OVERDECK_HOME_SECRET_ENTRIES.map(inHome), ...input.overdeckSecretPaths, ...input.homeSecretPaths];
  const maskedSocketDirs = unique([
    input.herdrSessionsDir,
    input.tmuxSocketDir,
    inHome('sockets'),
    input.xdgRuntimeDir,
    '/tmp/.X11-unix',
    ...(input.allowDocker ? [] : ['/var/run/docker.sock', '/run/docker.sock']),
  ]);
  const denyRead = unique([...secrets, ...input.homeTranscriptPaths, input.claudeProjectsDir, ...maskedSocketDirs]);
  const allowRead = unique([
    join(overdeckHome, 'agent-tokens', input.owner.kind, input.owner.id),
    ...input.homeAllowReadPaths,
    ...input.ownClaudeProjectDirs,
  ]);

  // A plain clone keeps its admin files at the top of its git dir, beside the data, so the whole
  // git dir stays read-only: the agent cannot commit there (agent workspaces are worktrees).
  const linked = input.gitDirs.filter((dirs) => dirs.gitDir !== dirs.commonDir);
  const plainGitDirs = unique(input.gitDirs.filter((dirs) => dirs.gitDir === dirs.commonDir).map((dirs) => dirs.gitDir));
  const ownWorktreeDirs = unique(linked.map((dirs) => dirs.gitDir));
  const commonDirs = unique(linked.map((dirs) => dirs.commonDir)).filter((dir) => !plainGitDirs.includes(dir));
  const keptAtTop = new Set([...GIT_COMMON_WRITABLE_ENTRIES, 'worktrees']);
  const commonDenied = linked.filter((dirs) => commonDirs.includes(dirs.commonDir)).flatMap((dirs) => [
    join(dirs.commonDir, 'config.worktree'),
    join(dirs.commonDir, 'commondir'),
    ...(dirs.commonEntries ?? []).filter((entry) => !keptAtTop.has(entry) && !isGitLockName(entry)).map((entry) => join(dirs.commonDir, entry)),
    ...(dirs.worktreeNames ?? []).map((name) => join(dirs.commonDir, 'worktrees', name)).filter((dir) => !ownWorktreeDirs.includes(dir)),
  ]);

  const allowWrite = unique([
    input.workspace,
    '/tmp',
    ...commonDirs.flatMap((dir) => GIT_COMMON_WRITABLE_ENTRIES.map((entry) => join(dir, entry))),
    ...ownWorktreeDirs,
    ...OVERDECK_HOME_WRITABLE_ENTRIES.map(inHome),
    input.agentCacheDir,
    ...input.extraAllowWrite,
  ]);

  const denyWrite = unique([
    ...denyRead,
    ...input.repoRoots.map((root) => join(root, '.git')),
    ...plainGitDirs,
    ...PROJECT_CONFIG_NAMES.map((name) => join(input.workspace, name)),
    ...input.projectConfigPaths,
    ...commonDenied,
    ...ownWorktreeDirs.flatMap((dir) => GIT_WORKTREE_DENIED_ENTRIES.map((entry) => join(dir, entry))),
  ]);

  return {
    denyRead,
    allowRead,
    claudeProjects: { root: input.claudeProjectsDir, own: unique(input.ownClaudeProjectDirs) },
    allowWrite,
    denyWrite,
    maskedSocketDirs,
    // rr-cache is never created; where it exists it is denied like any other entry, and the agent's
    // git runs with rerere.enabled=false (`SANDBOX_GIT_CONFIG`), so it never tries to write it.
    mkdirBeforeLaunch: unique([input.herdrSessionsDir, input.tmuxSocketDir, inHome('sockets'), input.agentCacheDir, input.claudeProjectsDir]),
    createBeforeLaunch: [
      ...unique([...commonDirs, ...ownWorktreeDirs]).map((dir) => ({ path: join(dir, 'config.worktree'), content: '' })),
      // `commondir` containing `.` names the git dir itself, so git reads exactly what it would
      // without the file; existing as a real file, it can be denied. No `shallow` placeholder: an
      // empty one would mark the repository shallow.
      ...commonDirs.map((dir) => ({ path: join(dir, 'commondir'), content: '.' })),
    ],
    allowAllUnixSockets: input.allowDocker,
    allowedDomains: ['*'],
    builtInTools: null,
    deniedTools: [],
    readOnlyWithin: null,
  };
}

/**
 * All that a managed bot has of Claude Code itself; the rest is the `overdeck` MCP server. The sandbox holds
 * Bash commands only: other built-in tools start cloud sessions, write to other sessions or schedule work.
 * So this names what is allowed, and a tool that a later version adds is closed until somebody adds it here.
 */
export const DELEGATED_TOOLS: readonly string[] = ['Read', 'Glob', 'Grep'];

/** The second layer, for a tool that is there in spite of `--tools`. Not complete, and it need not be. */
export const DELEGATED_DENIED_TOOLS: readonly string[] = [
  'Bash', 'BashOutput', 'Monitor', 'PowerShell', 'WebFetch', 'WebSearch',
  'Agent', 'Task', 'Workflow', 'Skill', 'SendMessage', 'RemoteTrigger', 'PushNotification', 'CronCreate', 'ScheduleWakeup', 'EnterWorktree',
  'Edit', 'Write', 'NotebookEdit',
];

/**
 * PAN-8187: the policy of a session that works on a job of a managed bot. Everything outside its own
 * cache goes through the broker (`authority-effects.ts`), so it gets three tools that read, no shell, no
 * network and no writable workspace. The operator's `allow_docker` and `allow_write` do not apply: they were given to
 * the operator's own agents, and a teammate can ask a bot.
 *
 * PAN-8188: the three tools read its working directory and its attachments, and nothing beside them. Its Claude project
 * directory is not among them: Claude Code keeps the transcript of every session with the same working directory there,
 * so those of the operator, of other people's chats, and of the session an invitation has replaced.
 */
export function buildDelegatedIsolationPolicy(input: IsolationPolicyInput): IsolationPolicy {
  const policy = buildIsolationPolicy({ ...input, allowDocker: false, extraAllowWrite: [], ownClaudeProjectDirs: [] });
  return {
    ...policy,
    allowWrite: [input.agentCacheDir],
    denyWrite: unique([...policy.denyWrite, input.workspace]),
    allowedDomains: [],
    builtInTools: [...DELEGATED_TOOLS],
    deniedTools: [...DELEGATED_DENIED_TOOLS],
    // Whoever may ask the bot would otherwise read what the operator's account can read.
    readOnlyWithin: unique([...input.workspaces, input.attachmentsDir]),
  };
}

/** The JSON the write guard hook reads (`OVERDECK_ISOLATION_POLICY`). */
export function serializePolicy(policy: IsolationPolicy): string {
  return `${JSON.stringify({ version: 1, allowWrite: policy.allowWrite, denyWrite: policy.denyWrite }, null, 2)}\n`;
}
