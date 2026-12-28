/**
 * PAN-6698 WI-12: the `gh` user's token, for REST reads that need response
 * headers (an ETag, `x-ratelimit-*`), which a `gh` exec never shows. One
 * `gh auth token` exec answers for ten minutes. The token stays in memory; it
 * is never logged or written.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { queueLedgerEntry } from './ledger.js';

const execFileAsync = promisify(execFile);

export const USER_TOKEN_TTL_MS = 10 * 60_000;

export type ReadGhToken = () => Promise<string>;

/** Local to this machine, so it is recorded at cost 0 and never gated. The host is named: `gh`'s default can be another, and its token must not go to github.com. */
async function execGhAuthToken(): Promise<string> {
  const { stdout } = await execFileAsync('gh', ['auth', 'token', '--hostname', 'github.com'], {
    encoding: 'utf-8', timeout: 10_000, env: { ...process.env, OVERDECK_GH_METERED: '1' },
  });
  return stdout;
}

let cached: { token: Promise<string | null>; at: number } | null = null;

async function readToken(read: ReadGhToken): Promise<string | null> {
  let token: string | null = null;
  try {
    token = (await read()).trim() || null;
  } catch {
    // Not logged in, or no `gh`: the caller reads null.
  }
  queueLedgerEntry({
    kind: 'call', caller: 'github-state', pool: 'user', bucket: 'rest', cost: 0, estimated: false,
    outcome: token === null ? 'error' : 'ok', family: 'other', op: 'auth token',
  });
  return token;
}

/** The `gh` user's token, or null when `gh` has none. A failure is not cached. */
export async function getGhUserToken(read: ReadGhToken = execGhAuthToken): Promise<string | null> {
  if (cached && Date.now() - cached.at < USER_TOKEN_TTL_MS) return cached.token;
  const entry = { token: readToken(read), at: Date.now() };
  cached = entry;
  const token = await entry.token;
  if (token === null && cached === entry) cached = null;
  return token;
}

export type GitProtocol = 'ssh' | 'https';

let cachedProtocol: { protocol: Promise<GitProtocol>; at: number } | null = null;

async function readGitProtocol(): Promise<GitProtocol> {
  try {
    // git-config-write-ok: reads a setting of gh, not a repository's git config.
    const { stdout } = await execFileAsync('gh', ['config', 'get', 'git_protocol', '--host', 'github.com'], {
      encoding: 'utf-8', timeout: 10_000, env: { ...process.env, OVERDECK_GH_METERED: '1' },
    });
    return stdout.trim() === 'ssh' ? 'ssh' : 'https';
  } catch {
    return 'https';
  }
}

/** PAN-7686: how `gh` clones from github.com. It reads a local file, so it spends no limit. */
export function ghGitProtocol(): Promise<GitProtocol> {
  if (!cachedProtocol || Date.now() - cachedProtocol.at >= USER_TOKEN_TTL_MS) cachedProtocol = { protocol: readGitProtocol(), at: Date.now() };
  return cachedProtocol.protocol;
}

/** Forget the token: after GitHub answered 401 to it, when a person asks anew, and between tests. A new login can change the protocol too. */
export function forgetGhUserToken(): void {
  cached = null;
  cachedProtocol = null;
}
