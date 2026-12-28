/**
 * Which of the user's tokens and sign-ins this process may use (PAN-7850).
 *
 * The user's home (`~/.overdeck`) uses all of them. An other home, an `OVERDECK_HOME` whose real path is
 * another folder, has only its own, unless `user_access` in its own config.yaml names more:
 *
 *   user_access: [env-file, shell, github-app, gh, glab]
 *
 * A name takes that one thing from the user. An absent key, `[]` and an unreadable file take nothing.
 * `OVERDECK_ISOLATED=1` marks a sandboxed agent; `applyUserAccess` (env-loader.ts) drops nothing there.
 *
 * Every process start loads this module, so it imports only node built-ins, `yaml` and leaf modules.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parse } from 'yaml';
import { getCanonicalOverdeckHome, getOverdeckHome } from './paths.js';
import { canonicalPath } from './projects/path-containment.js';
import { shellQuote } from './shell-quote.js';

const USER_ACCESS_SOURCES = ['env-file', 'shell', 'github-app', 'gh', 'glab'] as const;
export type UserAccessSource = (typeof USER_ACCESS_SOURCES)[number];

export interface UserAccess {
  /** The real path of this process's home. */
  readonly home: string;
  readonly isUsersHome: boolean;
  /** What is taken from the user; all five in the user's home. */
  readonly takes: ReadonlySet<UserAccessSource>;
  /** Entries of `user_access` that mean nothing. */
  readonly unknownNames: readonly string[];
  /** config.yaml has a `user_access` key. */
  readonly isAnswered: boolean;
  /** The one `.overdeck.env` this process reads. */
  readonly envFile: string;
  /** Below OVERDECK_HOME as it is written, because its users compare the two. */
  readonly githubAppDir: string;
}

/**
 * The variables that give access to a tracker or a forge. An other home drops them by name at start: a
 * process cannot tell an inherited token from one that was set on purpose.
 */
export const TRACKER_VARIABLES: readonly string[] = [
  'GITHUB_TOKEN', 'GH_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN', 'GITHUB_REPOS',
  'LINEAR_API_KEY',
  'GITLAB_TOKEN', 'GITLAB_ACCESS_TOKEN', 'OAUTH_TOKEN',
  'RALLY_API_KEY',
  'JIRA_API_TOKEN', 'JIRA_EMAIL', 'JIRA_BASE_URL',
];

/**
 * The names of the variables that the shell set and this home did not take, for the start log and `pan doctor`.
 * They travel in the environment because `pan up` starts the dashboard when they are already gone.
 */
export const SHELL_LEFT_OUT = 'OVERDECK_SHELL_LEFT_OUT';

/** The value of `user_access` in this home's config.yaml; undefined without the key or a readable file. */
function readUserAccessKey(configFile: string): unknown {
  try {
    return (parse(readFileSync(configFile, 'utf-8')) as { user_access?: unknown } | null)?.user_access;
  } catch {
    return undefined;
  }
}

/** Changes with every write to the file; '' while it cannot be read. */
function fileStamp(path: string): string {
  try {
    const { mtimeMs, size } = statSync(path);
    return `${mtimeMs}:${size}`;
  } catch {
    return '';
  }
}

function resolveUserAccess(home: string, isUsersHome: boolean, configFile: string): UserAccess {
  const answer = isUsersHome ? undefined : readUserAccessKey(configFile);
  const names = [answer ?? []].flat().map(String);
  const takes = new Set(isUsersHome ? USER_ACCESS_SOURCES : USER_ACCESS_SOURCES.filter((name) => Array.isArray(answer) && names.includes(name)));
  return {
    home,
    isUsersHome,
    takes,
    unknownNames: names.filter((name) => !(takes as ReadonlySet<string>).has(name)),
    isAnswered: answer !== undefined,
    envFile: takes.has('env-file') ? join(homedir(), '.overdeck.env') : join(home, '.overdeck.env'),
    githubAppDir: join(takes.has('github-app') ? getCanonicalOverdeckHome() : resolve(getOverdeckHome()), 'github-app'),
  };
}

let known: { key: string; stamp: string; configFile: string; access: UserAccess } | null = null;

/** The access of this process. Read again when HOME, OVERDECK_HOME or this home's config.yaml changes. */
export function userAccess(): UserAccess {
  const key = `${homedir()}\0${getOverdeckHome()}`;
  if (known?.key === key && (known.access.isUsersHome || known.stamp === fileStamp(known.configFile))) return known.access;
  const home = canonicalPath(getOverdeckHome());
  const isUsersHome = home === canonicalPath(getCanonicalOverdeckHome());
  const configFile = join(home, 'config.yaml');
  const stamp = isUsersHome ? '' : fileStamp(configFile);
  known = { key, stamp, configFile, access: resolveUserAccess(home, isUsersHome, configFile) };
  return known.access;
}

/**
 * The stand-in token of a home without a sign-in. A folder of its own is not enough: without a login in it,
 * `gh` and `glab` still ask the keyring of the user. Overdeck's own doors read it as "not signed in".
 */
export const NO_SIGN_IN = 'overdeck-no-sign-in';

/** A token from the environment for Overdeck's own calls: the stand-in is no token. */
export const realToken = (token: string | undefined): string | undefined => (token === NO_SIGN_IN ? undefined : token);

const GITHUB_SIGN_INS = ['GH_TOKEN', 'GITHUB_TOKEN'] as const;
const GITLAB_SIGN_INS = ['GITLAB_TOKEN', 'GITLAB_ACCESS_TOKEN', 'OAUTH_TOKEN'] as const;

/** A line of glab's config.yml with a token, for `RegExp` and `grep -E`. glab creates the file without one. */
const GLAB_TOKEN_LINE = '^ *token: *(!!null *)?["\']?[^ "\'#!]';

export function hasGlabToken(configFile: string): boolean {
  try {
    return readFileSync(configFile, 'utf-8').split(/\r?\n/).some((line) => new RegExp(GLAB_TOKEN_LINE).test(line));
  } catch {
    return false;
  }
}

/** Points `gh` and `glab` of an other home at folders of its own, after its env file is loaded. */
export function applyOwnSignIns(env: NodeJS.ProcessEnv): void {
  const { home, takes } = userAccess();
  if (!takes.has('gh')) {
    env.GH_CONFIG_DIR ||= join(home, 'gh');
    if (!GITHUB_SIGN_INS.some((name) => env[name]) && !existsSync(join(env.GH_CONFIG_DIR, 'hosts.yml'))) env.GH_TOKEN = NO_SIGN_IN;
  }
  if (!takes.has('glab')) {
    env.GLAB_CONFIG_DIR ||= join(home, 'glab');
    if (!GITLAB_SIGN_INS.some((name) => env[name]) && !hasGlabToken(join(env.GLAB_CONFIG_DIR, 'config.yml'))) env.GITLAB_TOKEN = NO_SIGN_IN;
  }
}

/**
 * The same for an agent in a terminal pane, which does not inherit the dashboard's environment. The sign-in is
 * looked up when the launcher runs. No token is ever written into a launcher; none of this in the user's home.
 */
export function userAccessLauncherLines(): string[] {
  const { home, isUsersHome, takes } = userAccess();
  if (isUsersHome) return [];
  return [
    ...(takes.has('shell') ? [] : [`unset ${TRACKER_VARIABLES.join(' ')}`]),
    ...(takes.has('gh') ? [] : [
      `export GH_CONFIG_DIR=${shellQuote(join(home, 'gh'))}`,
      `[ -n "$GH_TOKEN$GITHUB_TOKEN" ] || [ -e "$GH_CONFIG_DIR/hosts.yml" ] || export GH_TOKEN=${NO_SIGN_IN}`,
    ]),
    ...(takes.has('glab') ? [] : [
      `export GLAB_CONFIG_DIR=${shellQuote(join(home, 'glab'))}`,
      `[ -n "$GITLAB_TOKEN$GITLAB_ACCESS_TOKEN$OAUTH_TOKEN" ] || grep -Eq ${shellQuote(GLAB_TOKEN_LINE)} "$GLAB_CONFIG_DIR/config.yml" 2>/dev/null || export GITLAB_TOKEN=${NO_SIGN_IN}`,
    ]),
  ];
}
