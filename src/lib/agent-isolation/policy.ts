/**
 * PAN-5754 D-8: the isolation policy for an isolated Claude Code agent, as pure data.
 *
 * One policy feeds the Claude Code settings file (sandbox + permission deny rules),
 * the write guard hook (`serializePolicy`) and `pan doctor`. Every path is absolute.
 *
 * - `denyRead`: the operator secret set plus the masked socket directories.
 * - `allowRead`: the owner's own token directory, re-allowed inside `agent-tokens/`.
 * - `allowWrite`: the workspace, `/tmp`, the git common dirs, an allowlist inside
 *   `<OVERDECK_HOME>` (the databases, `logs/`, `tmp/`, the gate admission queue), the
 *   package caches present at launch, and `agents.isolation.allow_write`. Every other
 *   entry of `<OVERDECK_HOME>` stays read-only, including `agent-api/` and `isolation/`.
 * - `denyWrite`: everything in `denyRead`, the workspace's `.git` pointer files, `.claude/` and
 *   `.mcp.json`, each git common dir's `hooks/` and `config`, and the cache directories
 *   whose contents run outside the sandbox (MCP servers, browsers).
 * - `maskedSocketDirs`: Herdr, tmux, Overdeck, the user runtime dir, X11 and (unless
 *   `allowDocker`) the Docker socket. Deny-read is what blocks `connect()` (D-9).
 * - `mkdirBeforeLaunch`: masked directories the launcher creates when missing, so a
 *   server that starts later still lands under the mask.
 */
import { join } from 'node:path';

import { OVERDECK_DB_FILENAME } from '../overdeck/paths.js';

export interface IsolationPolicyInput {
  overdeckHome: string;
  homeDir: string;
  workspace: string;
  /** The workspace root and each child repo root (polyrepo); each `<root>/.git` file (a worktree pointer) is write-denied. */
  repoRoots: string[];
  /** `git rev-parse --git-common-dir` of every repo root, absolute. */
  gitCommonDirs: string[];
  owner: { kind: 'agent' | 'conversation'; id: string };
  herdrSessionsDir: string;
  tmuxSocketDir: string;
  xdgRuntimeDir: string;
  allowDocker: boolean;
  extraAllowWrite: string[];
  /** The package cache directories (from `PACKAGE_CACHE_DIRS`) that exist at launch. */
  existingCacheDirs: string[];
}

export interface IsolationPolicy {
  denyRead: string[];
  allowRead: string[];
  allowWrite: string[];
  denyWrite: string[];
  maskedSocketDirs: string[];
  mkdirBeforeLaunch: string[];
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
];

/** The only writable entries inside `<OVERDECK_HOME>` (D-8 write allow). */
export const OVERDECK_HOME_WRITABLE_ENTRIES: readonly string[] = [
  ...[OVERDECK_DB_FILENAME, 'panopticon.db', 'cache.db'].flatMap((db) => [db, `${db}-wal`, `${db}-shm`]),
  'logs',
  'tmp',
  join('verification-workers', 'admission'),
];

/** Package caches, relative to the home directory. Writable when present at launch. */
export const PACKAGE_CACHE_DIRS: readonly string[] = [
  '.npm', '.bun', '.cache', join('.local', 'share', 'pnpm'), '.yarn', '.gradle', '.m2', '.cargo', 'go', '.pub-cache',
];

/** Cache subdirectories whose contents run outside the sandbox, keyed by their cache dir. */
const CACHE_EXECUTABLE_DIRS: ReadonlyArray<readonly [cache: string, sub: string]> = [
  ['.bun', 'bin'],
  ['.cargo', 'bin'],
  ['go', 'bin'],
  ['.npm', '_npx'],
  ['.cache', 'ms-playwright'],
];

function unique(paths: string[]): string[] {
  return [...new Set(paths)];
}

export function buildIsolationPolicy(input: IsolationPolicyInput): IsolationPolicy {
  const { overdeckHome, homeDir } = input;
  const inHome = (entry: string) => join(overdeckHome, entry);

  const secrets = OVERDECK_HOME_SECRET_ENTRIES.map(inHome);
  const maskedSocketDirs = unique([
    input.herdrSessionsDir,
    input.tmuxSocketDir,
    inHome('sockets'),
    input.xdgRuntimeDir,
    '/tmp/.X11-unix',
    ...(input.allowDocker ? [] : ['/var/run/docker.sock', '/run/docker.sock']),
  ]);
  const denyRead = unique([...secrets, ...maskedSocketDirs]);
  const allowRead = [join(overdeckHome, 'agent-tokens', input.owner.kind, input.owner.id)];

  const allowWrite = unique([
    input.workspace,
    '/tmp',
    ...input.gitCommonDirs,
    ...OVERDECK_HOME_WRITABLE_ENTRIES.map(inHome),
    ...input.existingCacheDirs,
    ...input.extraAllowWrite,
  ]);

  const existingCaches = new Set(input.existingCacheDirs);
  const commonDirs = new Set(input.gitCommonDirs);
  const denyWrite = unique([
    ...denyRead,
    // A plain clone's `.git` is its common dir, which must stay writable (its hooks/ and config are denied below).
    ...input.repoRoots.map((root) => join(root, '.git')).filter((gitPath) => !commonDirs.has(gitPath)),
    join(input.workspace, '.claude'),
    join(input.workspace, '.mcp.json'),
    ...input.gitCommonDirs.flatMap((dir) => [join(dir, 'hooks'), join(dir, 'config')]),
    ...CACHE_EXECUTABLE_DIRS
      .filter(([cache]) => existingCaches.has(join(homeDir, cache)))
      .map(([cache, sub]) => join(homeDir, cache, sub)),
  ]);

  return {
    denyRead,
    allowRead,
    allowWrite,
    denyWrite,
    maskedSocketDirs,
    mkdirBeforeLaunch: unique([input.herdrSessionsDir, input.tmuxSocketDir, inHome('sockets')]),
  };
}

/** The JSON the write guard hook reads (`OVERDECK_ISOLATION_POLICY`). */
export function serializePolicy(policy: IsolationPolicy): string {
  return `${JSON.stringify({ version: 1, allowWrite: policy.allowWrite, denyWrite: policy.denyWrite }, null, 2)}\n`;
}
